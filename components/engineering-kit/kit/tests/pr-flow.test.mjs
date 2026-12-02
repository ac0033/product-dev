// PR 双审与合并入口测试（复审流程 reviewFlow 为 pr）：推送核对不要求复审记录、登记时核对 PR 与 CI、
// 合并前核对两项审查绑定最终提交、gh 失败不放行、同步与回滚。对应功能契约 contract-pr-review-merge.md 的验收标准。
// gh 一律用假的实现注入，不访问网络；git 状态用临时仓库真实运行。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { normalizeConfig, toFlat, toProfile } from '../gate/config.mjs';
import { runGate } from '../gate/gate.mjs';
import { ciStatus, readRecord } from '../gate/lib.mjs';
import { ciLines, mergePr } from '../gate/merge.mjs';
import { recordReview } from '../gate/review.mjs';
import { runSmoke } from '../gate/smoke.mjs';
import { verify } from '../gate/verify.mjs';
import { classify } from '../hooks/pre-bash.mjs';
import { BUNDLE_ROOT, extractTag, syncKit } from '../sync.mjs';
import { mergedPrGh, commitAll, failingData, featureRepo, git, read, reportFile, reviewData, reviewDataFile, SRC_HEADER, tmpRepo, trackTmp, write } from './helpers.mjs';

/** 合格的复审数据（ek-review/1）的两节文字：合计超过测试配置的最少字数（60 字）。 */
const SECTIONS = { 范围: '读了 dedup 函数、调用方和对应测试，确认改动范围与说明一致。', 作者的验证: '核对了作者给出的测试输出，边界条件（空数组、重复项）均有覆盖，没有重跑。' };

/** 通过的数据；不通过的数据带一条合格的中级发现。被审提交与基准由调用方给（pr 流程必填）。 */
const passData = (over = {}) => reviewData({ sections: SECTIONS, ...over });
const failData = (over = {}) => failingData({ sections: SECTIONS, ...over });

/**
 * PR 的最终提交：每个测试仓库建好后记下（newPrRepo）。被审提交必须是本地真实存在的提交，
 * 数据的 reviewedCommit 要等于假 gh 返回的 headRefOid，所以假 gh 与数据都用它；NEW_HEAD 是“复审后 PR 又推送”的假提交号。
 */
let HEAD = null;
const NEW_HEAD = 'b'.repeat(40);

/** 与主干的分叉点：完整覆盖时数据的被审基准。 */
const forkOf = (root, head = HEAD) => (head ? git(root, ['merge-base', 'main', head]).trim() : null);

/** 当前 PR 的完整覆盖数据（被审提交 = PR 最终提交，基准 = 与主干的分叉点）。 */
const dataFor = (root, kind, verdict, over = {}) => (verdict === 'fail' || verdict === 'accept' ? failData : passData)({ kind, reviewedCommit: HEAD, reviewedBase: forkOf(root), ...over });

/** 在功能分支上提交一份代码改动，返回提交号。 */
function codeCommit(root, tag) {
  write(root, 'src/dedup.ts', `${SRC_HEADER}export function dedup(items: string[]) {\n  return [...new Set(items)].sort(); // ${tag}\n}\n`);
  write(root, 'test/dedup.test.ts', `import { dedup } from '../src/dedup.ts';\nassert.ok(dedup, '${tag}');\n`);
  commitAll(root, tag);
  return git(root, ['rev-parse', 'HEAD']).trim();
}

/** pr 流程的功能分支仓库：默认已提交一份代码改动，它就是 PR 的最终提交（记进 HEAD）；commit: false 时功能分支上没有提交。 */
function newPrRepo(config = {}, { commit = true } = {}) {
  const root = featureRepo({ reviewFlow: 'pr', ...config });
  HEAD = commit ? codeCommit(root, 'pr-head') : git(root, ['rev-parse', 'HEAD']).trim();
  return root;
}

/** 全部通过的检查：检查运行成功、提交状态成功（未配置必需检查名时每一项都算必需，须为成功）。 */
const GREEN = [
  { __typename: 'CheckRun', name: 'test', status: 'COMPLETED', conclusion: 'SUCCESS' },
  { __typename: 'StatusContext', context: 'lint', state: 'SUCCESS' },
];

/** 跳过与中性的检查（只有列为非必需时才放行）。 */
const SOFT = [
  { __typename: 'CheckRun', name: 'e2e', status: 'COMPLETED', conclusion: 'SKIPPED' },
  { __typename: 'CheckRun', name: 'info', status: 'COMPLETED', conclusion: 'NEUTRAL' },
];

/** gh pr view 的输出。 */
function prView({ state = 'OPEN', head = HEAD, checks = GREEN, files = ['src/dedup.ts', 'test/dedup.test.ts'] } = {}) {
  return { state, baseRefName: 'main', headRefOid: head, statusCheckRollup: checks, files: files.map((p) => ({ path: p, additions: 1, deletions: 0 })) };
}

/** 假的 gh：pr view 返回给定 PR，其余命令成功；所有调用记在 calls 里。 */
const fakeGh = mergedPrGh;

/** 合并命令是否被调用过。 */
const merged = (gh) => gh.calls.some((a) => a[1] === 'merge');

/** 配置为 pr 流程的功能分支仓库（已提交一份代码改动作为 PR 的最终提交）；prRepoEmpty 的功能分支上没有提交。 */
const prRepo = () => newPrRepo();
const prRepoEmpty = () => newPrRepo({}, { commit: false });

/** 登记一项审查（pass/fail 带合格的复审数据，defer 带理由）。数据的被审提交是 PR 最终提交，基准是与主干的分叉点。 */
function register(root, gh, kind, verdict = 'pass', extra = {}) {
  const base = { root, verdict, pr: '7', kind, gh, ...extra };
  if (verdict === 'defer') return recordReview({ reason: '低风险小改动，并入本周巡检', ...base });
  return recordReview({ reviewer: 'feature-dev:code-reviewer', reportPath: reviewDataFile(dataFor(root, kind, verdict)), summary: 's', ...base });
}

// 验收 1 由现有 pre-push 测试覆盖；这里补“pre-push 项目不受新参数影响”。
test('pre-push 流程：不接受 --pr，合并入口报错说明未启用 pr 流程', () => {
  const root = featureRepo();
  const gh = fakeGh(prView());
  assert.match(register(root, gh, 'code').message, /pre-push/);
  assert.throws(() => mergePr({ root, pr: '7', gh }), /未启用 pr 流程/);
  assert.equal(gh.calls.length, 0, 'pre-push 项目不应调用 gh');
});

test('配置：reviewFlow 默认 pre-push，只认 pre-push 与 pr；扁平回滚再升级不丢失', () => {
  assert.equal(normalizeConfig({ profile: 2 }).reviewFlow, 'pre-push');
  assert.equal(normalizeConfig({}).reviewFlow, 'pre-push');
  assert.throws(() => normalizeConfig({ profile: 2, modules: { gate: { reviewFlow: 'post-merge' } } }), /reviewFlow/);
  assert.throws(() => normalizeConfig({ reviewFlow: 'PR' }), /reviewFlow/);
  const prof = toProfile({ reviewFlow: 'pr' });
  assert.equal(prof.modules.gate.reviewFlow, 'pr');
  const flat = toFlat(prof);
  assert.equal(flat.reviewFlow, 'pr');
  assert.equal(toProfile(flat).modules.gate.reviewFlow, 'pr');
});

test('验收 2：pr 流程推送核对——有通过的测试记录、没有复审记录即通过', () => {
  const root = prRepoEmpty();
  write(root, 'src/dedup.ts', `${SRC_HEADER}export function dedup(items: string[]) {\n  return [...new Set(items)].sort();\n}\n`);
  write(root, 'test/dedup.test.ts', "import { dedup } from '../src/dedup.ts';\nassert.ok(dedup, 'sorted');\n");
  assert.equal(runGate({ root }).ok, true);
  commitAll(root, 'feat: dedup sorted');
  assert.equal(readRecord(root, 'review.json'), null);
  const res = verify({ root });
  assert.equal(res.ok, true, JSON.stringify(res.problems));
  // 测试记录仍然必需
  write(root, 'src/dedup.ts', `${SRC_HEADER}export function dedup(items: string[]) {\n  return items;\n}\n`);
  write(root, 'test/dedup.test.ts', "import { dedup } from '../src/dedup.ts';\nassert.ok(dedup, 'plain');\n");
  commitAll(root, 'feat: plain');
  assert.equal(verify({ root }).ok, false, '代码变化后测试记录失效，仍应拒绝');
});

test('验收 3：CI 有检查失败、仍在运行、或一项检查都没有时拒绝登记', () => {
  const cases = [
    [...GREEN, { __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' }],
    [...GREEN, { __typename: 'CheckRun', name: 'unit', status: 'IN_PROGRESS', conclusion: '' }],
    [...GREEN, { __typename: 'StatusContext', context: 'deploy', state: 'PENDING' }],
    [],
  ];
  for (const checks of cases) {
    const root = prRepo();
    const r = register(root, fakeGh(prView({ checks })), 'code');
    assert.equal(r.ok, false, JSON.stringify(checks));
    assert.match(r.message, /CI/);
    assert.equal(fs.existsSync(path.join(root, '.git', 'engineering-gate', 'pr', '7', 'code.json')), false, '拒绝时不写记录');
  }
});

test('必需检查：未配置 requiredChecks 时每一项都算必需，跳过或中性的检查拦下登记与合并', () => {
  for (const soft of SOFT) {
    const root = prRepo();
    const view = prView({ checks: [...GREEN, soft] });
    const r = register(root, fakeGh(view), 'code');
    assert.equal(r.ok, false, soft.name);
    assert.match(r.message, new RegExp(`必需检查没有成功：${soft.name}`));
    assert.match(r.message, /未配置 modules\.gate\.requiredChecks/);
    const gh = fakeGh(view);
    const res = mergePr({ root, pr: '7', gh });
    assert.equal(res.ok, false);
    assert.equal(merged(gh), false);
  }
});

test('必需检查：列出 requiredChecks 后，必需检查须成功，跳过或中性只放行非必需检查，合并输出分开报告', () => {
  const root = newPrRepo({ requiredChecks: ['test', 'lint'] });
  const view = prView({ checks: [...GREEN, ...SOFT, { __typename: 'CheckRun', name: 'docs', status: 'COMPLETED', conclusion: 'SUCCESS' }] });
  assert.equal(register(root, fakeGh(view), 'code').ok, true);
  assert.equal(register(root, fakeGh(view), 'consistency').ok, true);
  const gh = fakeGh(view);
  const res = mergePr({ root, pr: '7', gh });
  assert.equal(res.ok, true, JSON.stringify(res.problems));
  assert.ok(merged(gh));
  assert.deepEqual(res.ci.passed, [{ name: 'test', label: 'test', required: true }, { name: 'lint', label: 'lint', required: true }, { name: 'docs', label: 'docs', required: false }]);
  assert.deepEqual(res.ci.skipped, [{ name: 'e2e', label: 'e2e', result: 'SKIPPED' }, { name: 'info', label: 'info', result: 'NEUTRAL' }]);
  assert.deepEqual(ciLines(res.ci), [
    'CI 必需检查成功：test、lint',
    'CI 非必需检查成功：docs',
    'CI 非必需检查跳过或中性（放行，不算通过）：e2e（SKIPPED）、info（NEUTRAL）',
  ]);
  // 必需检查被跳过、非必需检查失败、列出的必需检查没有出现在 PR 上：都拒绝
  for (const [checks, why] of [
    [[{ ...GREEN[0], conclusion: 'SKIPPED' }, GREEN[1]], /必需检查没有成功：test/],
    [[...GREEN, { __typename: 'CheckRun', name: 'e2e', status: 'COMPLETED', conclusion: 'FAILURE' }], /CI 检查未通过：e2e/],
    // 找不到的必需检查：提示里列出本次 PR 上实际看到的检查名，便于改正配置
    [[GREEN[0], ...SOFT], /必需检查没有出现在 PR 上：lint（.*job 名.*本次 PR 上的检查名：test、e2e、info）/],
  ]) {
    const r = register(newPrRepo({ requiredChecks: ['test', 'lint'] }), fakeGh(prView({ checks })), 'code');
    assert.equal(r.ok, false, JSON.stringify(checks));
    assert.match(r.message, why);
  }
});

test('必需检查：同一工作流里同名的检查合在一起判定（同一个 job 跑了两份）：一份成功、其余跳过算成功，有失败或运行中仍拦；不同工作流的同名检查各算一组', () => {
  const run = (conclusion) => ({ __typename: 'CheckRun', name: 'test', status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion });
  const lint = GREEN[1];
  const repo = () => newPrRepo({ requiredChecks: ['test', 'lint'] });
  assert.equal(register(repo(), fakeGh(prView({ checks: [run('SUCCESS'), run('SKIPPED'), lint] })), 'code').ok, true, '成功加跳过：算成功');
  for (const [checks, why] of [
    [[run('SUCCESS'), run('FAILURE'), lint], /CI 检查未通过：test（FAILURE）/],
    [[run('SUCCESS'), run(''), lint], /CI 检查未通过：test（IN_PROGRESS）/],
    [[run('SKIPPED'), run('NEUTRAL'), lint], /必需检查没有成功：test（SKIPPED、NEUTRAL；/],
  ]) {
    const r = register(repo(), fakeGh(prView({ checks })), 'code');
    assert.equal(r.ok, false, JSON.stringify(checks));
    assert.match(r.message, why);
  }
  // 不同工作流里的同名检查不互相抵：CI 里必需的 test 被跳过，另一个工作流里同名的 test 成功，仍拦
  const crossWf = [{ ...run('SKIPPED'), workflowName: 'CI' }, { ...run('SUCCESS'), workflowName: 'Release' }, lint];
  const cross = register(repo(), fakeGh(prView({ checks: crossWf })), 'code');
  assert.equal(cross.ok, false, '跨工作流同名的成功不能抵掉被跳过的必需检查');
  assert.match(cross.message, /必需检查没有成功：CI \/ test（SKIPPED；/, '同名的检查分在几组时，显示名带上工作流名');
  // 同一工作流里的两份（push 与 pull_request）照常合并
  const sameWf = [{ ...run('SKIPPED'), workflowName: 'CI' }, { ...run('SUCCESS'), workflowName: 'CI' }, lint];
  assert.equal(register(repo(), fakeGh(prView({ checks: sameWf })), 'code').ok, true);
  // 非必需的同名检查全是跳过或中性：放行，报告里合成一项
  const root = repo();
  const view = prView({ checks: [...GREEN, { ...SOFT[0] }, { ...SOFT[0], conclusion: 'NEUTRAL' }] });
  register(root, fakeGh(view), 'code');
  register(root, fakeGh(view), 'consistency');
  const res = mergePr({ root, pr: '7', gh: fakeGh(view) });
  assert.equal(res.ok, true, JSON.stringify(res.problems));
  assert.deepEqual(res.ci.skipped, [{ name: 'e2e', label: 'e2e', result: 'SKIPPED、NEUTRAL' }]);
});

test('F4 同名的检查分在几组时，报告里的显示名带上工作流名，不打印“test、test”', () => {
  const run = (workflowName, conclusion = 'SUCCESS') => ({ __typename: 'CheckRun', name: 'test', workflowName, status: 'COMPLETED', conclusion });
  const ok = ciStatus([run('CI'), run('Release'), GREEN[1]], ['test', 'lint']);
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.passed.map((p) => p.label), ['CI / test', 'Release / test', 'lint']);
  assert.deepEqual(ok.passed.map((p) => p.name), ['test', 'test', 'lint'], 'name 仍是与必需检查名同一写法的检查名');
  assert.deepEqual(ciLines(ok), ['CI 必需检查成功：CI / test、Release / test、lint']);
  const bad = ciStatus([run('CI'), run('Release', 'FAILURE'), GREEN[1]]);
  assert.deepEqual(bad.problems, ['CI 检查未通过：Release / test（FAILURE）']);
  const soft = ciStatus([run('CI', 'SKIPPED'), run('Release', 'NEUTRAL'), GREEN[1]], ['lint']);
  assert.deepEqual(ciLines(soft), ['CI 必需检查成功：lint', 'CI 非必需检查跳过或中性（放行，不算通过）：CI / test（SKIPPED）、Release / test（NEUTRAL）']);
});

test('F7 第三方检查运行（工作流名为空）与同名的提交状态不混成一组：被跳过的检查运行不能被同名的成功状态抵掉', () => {
  // gh 对通过 Checks API 上报的第三方检查运行（如 CodeRabbit、codecov/patch）给的 workflowName 是空串，核对过公开仓库的 PR
  const app = { __typename: 'CheckRun', name: 'codecov/patch', workflowName: '', status: 'COMPLETED', conclusion: 'SKIPPED' };
  const status = { __typename: 'StatusContext', context: 'codecov/patch', state: 'SUCCESS' };
  const r = ciStatus([app, status], ['codecov/patch']);
  assert.equal(r.problems.length, 1, r.problems.join('\n'));
  assert.match(r.problems[0], /必需检查没有成功：codecov\/patch（CheckRun）（SKIPPED；/);
  assert.deepEqual(r.passed.map((p) => p.label), ['codecov/patch（StatusContext）']);
  // 单独出现时仍用检查名；没有 __typename 的旧输出照旧合并
  assert.deepEqual(ciStatus([status], ['codecov/patch']).passed, [{ name: 'codecov/patch', label: 'codecov/patch', required: true }]);
  assert.deepEqual(ciStatus([{ name: 'x', status: 'COMPLETED', conclusion: 'SKIPPED' }, { name: 'x', status: 'COMPLETED', conclusion: 'SUCCESS' }], ['x']).problems, []);
});

test('必需检查：requiredChecks 是判定策略字段，取基准提交上的配置，分支自己改的不生效', () => {
  const root = prRepo();
  const cfg = JSON.parse(read(root, 'engineering.config.json'));
  write(root, 'engineering.config.json', JSON.stringify({ ...cfg, requiredChecks: ['test', 'lint'] }, null, 2));
  commitAll(root, 'chore: 分支里放宽必需检查');
  const r = register(root, fakeGh(prView({ checks: [...GREEN, SOFT[0]] })), 'code');
  assert.equal(r.ok, false, '基准上没有列必需检查名，e2e 仍算必需');
  assert.match(r.message, /必需检查没有成功：e2e/);
});

test('配置：requiredChecks 默认为空，只认不重复的非空字符串数组；空时 toProfile 不写这一项', () => {
  assert.deepEqual(normalizeConfig({ profile: 2 }).requiredChecks, []);
  assert.deepEqual(normalizeConfig({ profile: 2, modules: { gate: { requiredChecks: ['test'] } } }).requiredChecks, ['test']);
  for (const bad of ['test', [''], ['a', 'a'], [1]]) {
    assert.throws(() => normalizeConfig({ profile: 2, modules: { gate: { requiredChecks: bad } } }), /requiredChecks/, JSON.stringify(bad));
  }
  assert.equal('requiredChecks' in toProfile({}).modules.gate, false);
  assert.deepEqual(toProfile(toFlat({ profile: 2, modules: { gate: { requiredChecks: ['test'] } } })).modules.gate.requiredChecks, ['test']);
});

test('验收 4：PR 已关闭或已合并时拒绝登记', () => {
  for (const state of ['CLOSED', 'MERGED']) {
    const r = register(prRepo(), fakeGh(prView({ state })), 'code');
    assert.equal(r.ok, false);
    assert.match(r.message, /不是打开状态/);
  }
});

test('登记：报告与复审者检查对 pr 流程照常生效；defer 只限一致性审且须写理由', () => {
  const root = prRepo();
  const gh = fakeGh(prView());
  assert.match(register(root, gh, 'code', 'pass', { reviewer: 'me-myself' }).message, /复审者/);
  assert.match(register(root, gh, 'code', 'pass', { reportPath: reviewDataFile(dataFor(root, 'code', 'pass', { sections: reviewData().sections })) }).message, /不少于/);
  assert.match(register(root, gh, 'code', 'pass', { reportPath: reviewDataFile(dataFor(root, 'code', 'fail')) }).message, /不通过|fail/);
  assert.match(register(root, gh, 'code', 'defer').message, /只有一致性审可以延期/);
  assert.match(register(root, gh, 'consistency', 'defer', { reason: ' ' }).message, /--reason/);
  assert.match(register(root, gh, 'tests').message, /--kind/);
  assert.throws(() => register(root, gh, 'code', 'pass', { pr: '../x' }), /PR 编号不合法/);
});

test('验收 5：两项审查都 pass、提交一致、CI 全过时合并，并带 --match-head-commit；记录在公共目录，跨工作树可见', () => {
  const root = prRepo();
  const gh = fakeGh(prView());
  assert.equal(register(root, gh, 'code').ok, true);
  assert.equal(register(root, gh, 'consistency').ok, true);
  const rec = JSON.parse(read(root, '.git/engineering-gate/pr/7/code.json'));
  assert.equal(rec.headSha, HEAD);
  assert.equal(rec.verdict, 'pass');
  assert.equal(rec.reviewer, 'feature-dev:code-reviewer');
  assert.ok(fs.existsSync(rec.report), '报告副本应已保存');
  assert.ok(rec.at);

  const wt = trackTmp(`${root}-wt`);
  git(root, ['worktree', 'add', '-q', '-b', 'merge-from-here', wt]);
  const res = mergePr({ root: wt, pr: '7', gh });
  assert.equal(res.ok, true, JSON.stringify(res.problems));
  assert.deepEqual(gh.calls.slice(-2), [
    ['pr', 'merge', '7', '--squash', '--match-head-commit', HEAD, '--delete-branch'],
    ['pr', 'view', '7', '--json', 'state,headRefOid,baseRefName'],
  ]);
});

test('验收 5（延期）：一致性审为写明理由的 defer 时也可合并；--method 改合并方式', () => {
  const root = prRepo();
  const gh = fakeGh(prView());
  register(root, gh, 'code');
  const d = register(root, gh, 'consistency', 'defer');
  assert.equal(d.ok, true, d.message);
  assert.equal(d.record.reason, '低风险小改动，并入本周巡检');
  assert.equal(d.record.headSha, HEAD);
  assert.equal(mergePr({ root, pr: '7', method: 'rebase', gh }).ok, true);
  assert.deepEqual(gh.calls.slice(-2), [
    ['pr', 'merge', '7', '--rebase', '--match-head-commit', HEAD, '--delete-branch'],
    ['pr', 'view', '7', '--json', 'state,headRefOid,baseRefName'],
  ]);
  assert.throws(() => mergePr({ root, pr: '7', method: 'fast-forward', gh }), /合并方式/);
});

test('验收 6：复审后 PR 又有新提交时拒绝合并，并指出哪份记录过期', () => {
  const root = prRepo();
  register(root, fakeGh(prView()), 'code');
  register(root, fakeGh(prView()), 'consistency');
  const gh = fakeGh(prView({ head: NEW_HEAD }));
  const res = mergePr({ root, pr: '7', gh });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.startsWith('代码复审记录已过期') && p.includes(NEW_HEAD.slice(0, 12))), res.problems.join('\n'));
  assert.ok(res.problems.some((p) => p.startsWith('一致性审记录已过期')), res.problems.join('\n'));
  assert.equal(merged(gh), false);
});

test('验收 7：缺少任一审查记录，或其中一份结论为 fail 时拒绝合并', () => {
  const root = prRepo();
  const gh = fakeGh(prView());
  register(root, gh, 'code');
  let res = mergePr({ root, pr: '7', gh });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('缺少一致性审记录')), res.problems.join('\n'));

  register(root, gh, 'consistency');
  const f = register(root, gh, 'code', 'fail');
  assert.equal(f.ok, true, f.message);
  res = mergePr({ root, pr: '7', gh });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('代码复审结论是 fail')), res.problems.join('\n'));
  assert.equal(merged(gh), false);

  const empty = prRepo();
  res = mergePr({ root: empty, pr: '7', gh });
  assert.ok(res.problems.some((p) => p.includes('缺少代码复审记录')));
});

test('验收 8：CI 在当前最终提交上未全过时拒绝合并（PR 已关闭也拒绝）', () => {
  const root = prRepo();
  register(root, fakeGh(prView()), 'code');
  register(root, fakeGh(prView()), 'consistency');
  for (const view of [
    prView({ checks: [...GREEN, { __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' }] }),
    prView({ checks: [] }),
    prView({ state: 'CLOSED' }),
  ]) {
    const gh = fakeGh(view);
    const res = mergePr({ root, pr: '7', gh });
    assert.equal(res.ok, false, JSON.stringify(view));
    assert.equal(merged(gh), false);
  }
});

test('验收 9：gh 不存在或调用失败时，登记与合并都报错，不放行', () => {
  const missing = () => ({ error: new Error('spawn gh ENOENT'), status: null });
  const failing = () => ({ status: 1, stdout: '', stderr: 'HTTP 401' });
  const badJson = () => ({ status: 0, stdout: '不是 json' });
  for (const gh of [missing, failing, badJson]) {
    const root = prRepo();
    assert.throws(() => register(root, gh, 'code'), /gh/);
    assert.throws(() => mergePr({ root, pr: '7', gh }), /gh/);
  }
  // 核对全部通过、但 gh pr merge 本身失败：报错，不报告“已合并”
  const root = prRepo();
  const ok = fakeGh(prView());
  register(root, ok, 'code');
  register(root, ok, 'consistency');
  const mergeFails = (args) => (args[1] === 'merge' ? { status: 1, stderr: 'Head branch was modified' } : ok(args));
  assert.throws(() => mergePr({ root, pr: '7', gh: mergeFails }), /gh pr merge 失败/);
});

test('钩子：直接 gh pr merge 被拒并指向 merge.mjs；merge.mjs 这条命令本身不被拦', () => {
  assert.equal(classify('node scripts/engineering/gate/merge.mjs 12'), 'other');
  assert.equal(classify('node "D:/proj/scripts/engineering/gate/merge.mjs" 12 --method rebase'), 'other');
  const hook = path.join(BUNDLE_ROOT, 'kit', 'hooks', 'pre-bash.mjs');
  const r = spawnSync(process.execPath, [hook], { input: JSON.stringify({ tool_input: { command: 'gh pr merge 12 --squash' } }), encoding: 'utf8' });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /node scripts\/engineering\/gate\/merge\.mjs <PR>/);
});

test('验收 10：pr 流程项目同步后有 merge.mjs、冒烟通过；回滚到 0.2.2 后旧流程可用，再升级 reviewFlow 仍在', async () => {
  const root = tmpRepo();
  const cfg = JSON.parse(read(BUNDLE_ROOT, 'kit/templates/engineering.config.json'));
  cfg.modules.gate.reviewFlow = 'pr';
  write(root, 'engineering.config.json', JSON.stringify(cfg, null, 2));
  write(root, 'README.md', '# 项目\n');
  commitAll(root, 'base');
  const r = syncKit({ target: root });
  assert.equal(r.ok, true, r.messages.join('\n'));
  assert.ok(fs.existsSync(path.join(root, 'scripts/engineering/gate/merge.mjs')), '同步后应有合并入口');
  assert.deepEqual(await runSmoke(root), []);

  const tag = 'engineering-kit-v0.2.2';
  if (spawnSync('git', ['-C', BUNDLE_ROOT, 'rev-parse', '--verify', '--quiet', `${tag}^{commit}`]).status !== 0) return; // 没有该标签的克隆里跳过回滚部分
  const old = trackTmp(extractTag(tag)); // 本文件的测试结束后统一删除
  const back = syncKit({ target: root, bundleRoot: old });
  assert.equal(back.ok, true, back.messages.join('\n'));
  assert.equal(fs.existsSync(path.join(root, 'scripts/engineering/gate/merge.mjs')), false, '旧版本没有合并入口');
  assert.equal(JSON.parse(read(root, 'engineering.config.json')).modules.gate.reviewFlow, 'pr', '项目配置取值保留');
  // 旧流程：推送核对要求复审记录
  commitAll(root, 'kit 0.2.2');
  git(root, ['checkout', '-q', '-b', 'feat']);
  write(root, 'tool.mjs', '// 小工具\n');
  commitAll(root, 'tool');
  const v = spawnSync(process.execPath, [path.join(root, 'scripts/engineering/gate/verify.mjs')], { cwd: root, encoding: 'utf8' });
  assert.equal(v.status, 1);
  assert.match(v.stderr, /没有复审记录/);
  // 再升级回当前版本
  git(root, ['checkout', '-q', 'main']);
  assert.equal(syncKit({ target: root }).ok, true);
  assert.equal(JSON.parse(read(root, 'engineering.config.json')).modules.gate.reviewFlow, 'pr');
});

test('H2：只改文档时也按配置解析带斜线的基准分支', () => {
  const root = newPrRepo({ base: 'refs/heads/release/v2' }, { commit: false });
  git(root, ['branch', 'release/v2', 'main']);
  write(root, 'README.md', '发布说明\n');
  commitAll(root, 'docs');
  const view = prView({ head: git(root, ['rev-parse', 'HEAD']).trim() });
  const wrong = fakeGh(view);
  const rejected = mergePr({ root, pr: '7', gh: wrong });
  assert.equal(rejected.ok, false);
  assert.match(rejected.problems.join(' '), /目标分支.*main.*release\/v2/);
  assert.equal(merged(wrong), false);
  const accepted = mergePr({ root, pr: '7', gh: fakeGh({ ...view, baseRefName: 'release/v2' }) });
  assert.equal(accepted.ok, true, accepted.problems.join(' '));
});

test('只改文档的 PR：没有任何审查记录、CI 全过时合并；CI 未过时拒绝', () => {
  // 0.6.0 起“只改文档”按本地差异判定：PR 的最终提交要在临时仓库里真的存在
  const root = prRepoEmpty();
  const docs = ['README.md', 'docs/04-开发/note.md'];
  for (const f of docs) write(root, f, '说明\n');
  commitAll(root, 'docs');
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const gh = fakeGh(prView({ files: docs, head }));
  const res = mergePr({ root, pr: '7', gh });
  assert.equal(res.ok, true, JSON.stringify(res.problems));
  assert.deepEqual(gh.calls.slice(-2), [
    ['pr', 'merge', '7', '--squash', '--match-head-commit', head, '--delete-branch'],
    ['pr', 'view', '7', '--json', 'state,headRefOid,baseRefName'],
  ]);

  const red = fakeGh(prView({ files: docs, head, checks: [...GREEN, { __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'FAILURE' }] }));
  const r2 = mergePr({ root, pr: '7', gh: red });
  assert.equal(r2.ok, false);
  assert.ok(r2.problems.some((p) => p.includes('CI 检查未通过')), r2.problems.join('\n'));
  assert.equal(merged(red), false);
});

test('文档与代码混合的 PR 没有审查记录时拒绝合并', () => {
  // 0.6.0 起按本地差异判定，混合改动在临时仓库里真的提交出来（否则最终提交不在本地，结论不说明问题）
  const root = prRepoEmpty();
  write(root, 'README.md', '# 说明\n');
  write(root, 'src/dedup.ts', `${SRC_HEADER}export const x = 1;\n`);
  commitAll(root, 'mixed');
  const gh = fakeGh(prView({ files: ['README.md', 'src/dedup.ts'], head: git(root, ['rev-parse', 'HEAD']).trim() }));
  const res = mergePr({ root, pr: '7', gh });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('缺少代码复审记录')), res.problems.join('\n'));
  assert.equal(merged(gh), false);
});

test('本地没有 PR 最终提交、或本地差异为空时不按只改文档处理（gh 的文件列表不作依据）', () => {
  // 0.6.0 前这里测的是 gh 文件列表为空或达到 100 个；现在 gh 的列表不再作为“只改文档”的依据，改测两种算不出或为空的本地情况
  const docs = Array.from({ length: 3 }, (_, i) => `docs/n${i}.md`);
  const gh = fakeGh(prView({ files: docs, head: 'a'.repeat(40) })); // 最终提交 a…a 不在本地
  const res = mergePr({ root: prRepo(), pr: '7', gh });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('缺少代码复审记录')), res.problems.join('\n'));
  assert.equal(merged(gh), false);

  const root = prRepoEmpty(); // 功能分支上没有任何提交：最终提交就是基准提交，差异为空
  const empty = fakeGh(prView({ files: docs, head: git(root, ['rev-parse', 'HEAD']).trim() }));
  const r2 = mergePr({ root, pr: '7', gh: empty });
  assert.equal(r2.ok, false);
  assert.ok(r2.problems.some((p) => p.includes('缺少代码复审记录')), r2.problems.join('\n'));
  assert.equal(merged(empty), false);
});

// ---------- 复审数据绑定被审提交与覆盖范围（H3、H7） ----------

test('H3 手工登记绑定被审提交：数据的 reviewedCommit 与登记时 PR 的最终提交不同 → 拒绝，写明“审的是 A，PR 现在是 B”，不写记录', () => {
  const root = prRepo();
  const earlier = git(root, ['rev-parse', 'HEAD~1']).trim();
  const gh = fakeGh(prView());
  const r = register(root, gh, 'code', 'pass', { reportPath: reviewDataFile(dataFor(root, 'code', 'pass', { reviewedCommit: earlier, reviewedBase: forkOf(root, earlier) })) });
  assert.equal(r.ok, false, r.message);
  assert.match(r.message, new RegExp(`${earlier.slice(0, 12)}.*${HEAD.slice(0, 12)}`));
  assert.equal(fs.existsSync(path.join(root, '.git', 'engineering-gate', 'pr', '7', 'code.json')), false, '拒绝时不写记录');
  assert.equal(fs.existsSync(path.join(root, '.git', 'engineering-gate', 'pr', '7', 'log.jsonl')), false);
  assert.equal(register(root, gh, 'code').ok, true, '被审提交就是 PR 最终提交时登记成功');
});

test('H7 部分差异不能放行：基准收窄到 PR 中间的提交或等于被审提交时，pass、accept 拒绝并写明缺哪段覆盖，fail 可登记且记为部分覆盖', () => {
  const root = prRepo();
  const first = HEAD;
  const second = codeCommit(root, 'second');
  HEAD = second;
  const gh = fakeGh(prView());
  const partial = (kind, verdict, base) => register(root, gh, kind, verdict, { reportPath: reviewDataFile(dataFor(root, kind, verdict, { reviewedBase: base })), userDecision: verdict === 'accept' ? '用户接受（测试）' : undefined });
  for (const base of [first, second]) {
    for (const verdict of ['pass', 'accept']) {
      const r = partial('code', verdict, base);
      assert.equal(r.ok, false, `${verdict} base=${base.slice(0, 7)}：${r.message}`);
      assert.match(r.message, /覆盖/);
    }
  }
  assert.equal(fs.existsSync(path.join(root, '.git', 'engineering-gate', 'pr', '7', 'code.json')), false, '拒绝时不写记录');
  const f = partial('code', 'fail', first);
  assert.equal(f.ok, true, f.message);
  assert.equal(f.record.coverage, 'partial');
  const full = register(root, gh, 'consistency', 'pass');
  assert.equal(full.ok, true, full.message);
  assert.equal(full.record.coverage, 'full');
});

test('H7 修后复核接上前一次的完整覆盖：基准是同种审查此前完整覆盖的被审提交时算完整覆盖；换了审查种类则不算', () => {
  const root = prRepo();
  const first = HEAD;
  assert.equal(register(root, fakeGh(prView()), 'code').ok, true);
  const second = codeCommit(root, 'second');
  HEAD = second;
  const gh = fakeGh(prView());
  const chained = register(root, gh, 'code', 'pass', { reportPath: reviewDataFile(dataFor(root, 'code', 'pass', { reviewedBase: first })) });
  assert.equal(chained.ok, true, chained.message);
  assert.equal(chained.record.coverage, 'full');
  const other = register(root, gh, 'consistency', 'pass', { reportPath: reviewDataFile(dataFor(root, 'consistency', 'pass', { reviewedBase: first })) });
  assert.equal(other.ok, false, '一致性审没有前一次完整覆盖可接，不算完整覆盖');
  assert.match(other.message, /覆盖/);
});

test('H7 合并入口只认完整覆盖：pass、accept 记录是部分覆盖或没有 coverage 字段（旧记录）时拒绝；defer 不要求', () => {
  const root = prRepo();
  const gh = fakeGh(prView());
  assert.equal(register(root, gh, 'code').ok, true);
  assert.equal(register(root, gh, 'consistency', 'defer').ok, true);
  const file = path.join(root, '.git', 'engineering-gate', 'pr', '7', 'code.json');
  const rec = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(rec.coverage, 'full');
  assert.equal(mergePr({ root, pr: '7', gh }).ok, true, '完整覆盖的 pass 加 defer 可合并');
  const partial = { ...rec, coverage: 'partial' };
  fs.writeFileSync(file, JSON.stringify(partial));
  const res = mergePr({ root, pr: '7', gh });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('只覆盖部分差异')), res.problems.join('\n'));
  delete partial.coverage;
  fs.writeFileSync(file, JSON.stringify(partial));
  const old = mergePr({ root, pr: '7', gh });
  assert.equal(old.ok, false, '没有 coverage 字段的旧记录同样拒绝');
  assert.ok(old.problems.some((p) => p.includes('只覆盖部分差异')), old.problems.join('\n'));
});

test('S1 Markdown 报告不再能登记（pr 流程）：传 .md 文本被拒，提示须为 ek-review/1 JSON，不写记录', () => {
  const root = prRepo();
  const md = '范围：读了 dedup 函数、调用方和对应测试。\n发现：无高、中级问题。\n作者的验证：核对了作者给出的测试输出，没有重跑。\n结论\n通过\n';
  const r = register(root, fakeGh(prView()), 'code', 'pass', { reportPath: reportFile(md) });
  assert.equal(r.ok, false);
  assert.match(r.message, /JSON/);
  assert.equal(fs.existsSync(path.join(root, '.git', 'engineering-gate', 'pr', '7', 'code.json')), false);
});
