// 轻量模式（mode=lite）与严格模式（mode=strict）双模式行为测试。
// 业务含义：lite 模式保证开发期功能分支自由推送、关闭编辑钩子和导出注释干扰、同时继续硬保护主干分支；
// 老项目未写 mode 时保持 strict 兼容，改回 mode=strict 可一键回退。
// 合并口径：lite 与 strict 共用唯一合并入口 merge.mjs——lite 免 JSON 复审登记，但照样核对最终提交 CI 全绿；
// 改动碰到敏感文件或超过规模阈值时，须带一句独立复审结论（--review）才合并，防止高风险改动被自行定成 L1 免审。
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { baseProtected, normalizeConfig, toFlat, toProfile } from '../gate/config.mjs';
import { checkComments } from '../gate/check-comments.mjs';
import { verify, verifyPush } from '../gate/verify.mjs';
import { mergePr, mergeWithUpdate, parseMergeArgs } from '../gate/merge.mjs';
import { ciClock, ciGh, ciView, commitAll, featureRepo, git as repoGit, greenCheck, heldLocks, mergedPrGh, pendingCheck, tmpDir, write } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOK_PRE_BASH = path.join(HERE, '..', 'hooks', 'pre-bash.mjs');
const HOOK_POST_EDIT = path.join(HERE, '..', 'hooks', 'post-edit.mjs');

function makeLiteRepo(mode = 'lite', extraGate = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ek-lite-'));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' });
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  fs.writeFileSync(
    path.join(dir, 'engineering.config.json'),
    JSON.stringify({
      profile: 2,
      modules: { gate: { mode, base: 'main', testCommand: 'node -e "process.exit(0)"', ...extraGate } },
      layout: { sourceGlobs: ['src/**/*.mjs'], testGlobs: ['tests/**/*.test.mjs'] },
      rules: { commentMode: mode === 'lite' ? 'off' : 'header+exports' },
    }),
  );
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/a.mjs'), 'export const x = 1;\n');
  git('add', '-A');
  git('commit', '-m', 'init');
  git('checkout', '-b', 'feat/demo');
  fs.writeFileSync(path.join(dir, 'src/a.mjs'), 'export const x = 2;\n');
  git('add', '-A');
  git('commit', '-m', 'change');
  return { dir, git, head: git('rev-parse', 'HEAD').trim() };
}

test('config：mode 缺省保持 strict 兼容，lite 显式配置可往返互转，commentMode 支持 off', () => {
  assert.equal(normalizeConfig({ profile: 2 }).mode, 'strict');
  assert.equal(normalizeConfig({ profile: 2, modules: { gate: { mode: 'lite' } } }).mode, 'lite');
  assert.equal(normalizeConfig({ profile: 2, rules: { commentMode: 'off' } }).commentMode, 'off');
  assert.throws(() => normalizeConfig({ profile: 2, modules: { gate: { mode: 'fast' } } }), /modules\.gate\.mode/);
  assert.equal(baseProtected({ mode: 'lite', reviewFlow: 'pre-push', protectBase: null }), true);
  assert.equal(baseProtected({ mode: 'lite', reviewFlow: 'pre-push', protectBase: false }), false);
  const prof = toProfile({ mode: 'lite', base: 'main', commentMode: 'off' });
  assert.equal(prof.modules.gate.mode, 'lite');
  assert.equal(toFlat(prof).mode, 'lite');
});

test('checkComments：commentMode=off 时直接放行无文件头和导出注释的文件', () => {
  const { dir } = makeLiteRepo('lite');
  try {
    const stats = {};
    const problems = checkComments({ root: dir, files: ['src/a.mjs'], config: { commentMode: 'off' }, stats });
    assert.deepEqual(problems, []);
    assert.deepEqual(stats, { checked: 0, exempt: 0 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verify 与 pre-push：lite 模式放行功能分支自由推送，但依然硬拦截直推 main', () => {
  const { dir, head } = makeLiteRepo('lite');
  try {
    const res = verify({ root: dir });
    assert.equal(res.ok, true);
    assert.match(res.note, /mode=lite/);

    // 推送到功能分支：通过
    const okPush = verifyPush({ root: dir, stdin: `refs/heads/feat/demo ${head} refs/heads/feat/demo ${'0'.repeat(40)}\n` });
    assert.equal(okPush.ok, true);

    // 直推 main：依然硬拦截
    const badPush = verifyPush({ root: dir, stdin: `refs/heads/feat/demo ${head} refs/heads/main ${'0'.repeat(40)}\n` });
    assert.equal(badPush.ok, false);
    assert.ok(badPush.problems.some((p) => p.includes('不允许直接推送基准分支 main')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hooks：lite 模式放行 post-edit，但直接合并一律拒绝（含跨仓库、--admin、gh api），仍拦截 --no-verify', () => {
  const { dir } = makeLiteRepo('lite');
  const strict = makeLiteRepo('strict');
  const bash = (command) => spawnSync(process.execPath, [HOOK_PRE_BASH], {
    input: JSON.stringify({ cwd: dir, tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8',
  });
  try {
    const editRes = spawnSync(process.execPath, [HOOK_POST_EDIT], {
      input: JSON.stringify({ cwd: dir, tool_input: { file_path: path.join(dir, 'src/a.mjs') } }),
      encoding: 'utf8',
    });
    assert.equal(editRes.status, 0);
    for (const command of [
      'gh pr merge 12 --squash',
      'gh pr merge 5 -R ac0033/product-dev --admin',
      `cd "${strict.dir}" && gh pr merge 5`,
      'gh api -X PUT repos/o/r/pulls/5/merge',
    ]) {
      const res = bash(command);
      assert.equal(res.status, 2, `lite 会话里应拒绝：${command}`);
      assert.match(res.stderr, /merge\.mjs/);
    }
    assert.equal(bash('git push --no-verify').status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(strict.dir, { recursive: true, force: true });
  }
});

test('verify：基准分支解析不了时，lite 不按工作区的值放行（先核对判定策略）', () => {
  const { dir } = makeLiteRepo('lite', { base: 'no-such-branch' });
  try {
    assert.throws(() => verify({ root: dir }), /判定策略/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('config：lite 的合并入口核对 CI，fullTests 为 ci 时不必改成 pr 流程', () => {
  const ci = { fullTests: 'ci', ciRunner: 'github-hosted', requiredChecks: ['test'] };
  assert.equal(normalizeConfig({ profile: 2, modules: { gate: { mode: 'lite', ...ci } } }).fullTests, 'ci');
  assert.throws(() => normalizeConfig({ profile: 2, modules: { gate: { mode: 'strict', ...ci } } }), /pr 流程/);
});

/** lite 模式的 PR 仓库：功能分支在 main 上加 files 里的改动并提交，返回仓库与最终提交。 */
function litePr(files, baseConfig = {}) {
  const root = featureRepo({ mode: 'lite', ...baseConfig });
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
  commitAll(root, 'lite 改动');
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  return { root, head };
}
const H40 = 'a'.repeat(40);
const mergeCall = (gh) => gh.calls.find((a) => a[0] === 'pr' && a[1] === 'merge');

test('lite 合并：小改动 CI 全绿即合并，不要求复审登记，仍绑定最终提交', () => {
  const { root, head } = litePr({ 'src/feature.ts': 'export const feature = 1;\n' });
  const gh = mergedPrGh(ciView(head));
  const res = mergePr({ root, pr: '7', gh });
  assert.equal(res.ok, true, res.problems.join('\n'));
  const call = mergeCall(gh);
  assert.ok(call.includes('--match-head-commit') && call.includes(head));
});

test('lite 合并：CI 未全绿、草稿或目标分支不符时不合并', () => {
  const { root, head } = litePr({ 'src/feature.ts': 'export const feature = 1;\n' });
  const red = { ...greenCheck, conclusion: 'FAILURE' };
  for (const view of [ciView(head, [red]), ciView(head, []), ciView(head, [greenCheck], { isDraft: true }), ciView(head, [greenCheck], { baseRefName: 'dev' })]) {
    const gh = mergedPrGh(view);
    const res = mergePr({ root, pr: '7', gh });
    assert.equal(res.ok, false);
    assert.equal(mergeCall(gh), undefined, '不应发出合并请求');
  }
});

test('lite 合并：碰到敏感文件时须带独立复审结论，带了才合并，结论在合并前写成 PR 评论、不覆盖合并提交正文', () => {
  for (const rel of ['engineering.config.json', '.github/workflows/ci.yml', 'src/auth/login.ts', 'db/migrations/001.sql', 'package.json', 'AGENTS.md']) {
    const { root, head } = litePr({ [rel]: rel === 'engineering.config.json' ? JSON.stringify({ base: 'main', mode: 'lite', testCommand: 'node pass.mjs' }) : 'x\n' });
    const gh = mergedPrGh(ciView(head));
    const res = mergePr({ root, pr: '7', gh });
    assert.equal(res.ok, false, `${rel} 应要求复审`);
    assert.ok(res.problems.some((p) => p.includes('--review') && p.includes(rel)), res.problems.join('\n'));
    assert.equal(mergeCall(gh), undefined);
    const gh2 = mergedPrGh(ciView(head));
    const ok = mergePr({ root, pr: '7', gh: gh2, review: 'codex：通过', reviewCommit: head });
    assert.equal(ok.ok, true, ok.problems.join('\n'));
    const call = mergeCall(gh2);
    assert.ok(!call.includes('--body'), '不覆盖仓库默认的合并提交正文');
    const comment = gh2.calls.find((a) => a[0] === 'pr' && a[1] === 'comment');
    assert.match(comment[comment.indexOf('--body') + 1], new RegExp(`独立复审：codex：通过（被审提交 ${head}）`));
    assert.ok(gh2.calls.indexOf(comment) < gh2.calls.indexOf(call), '复审留痕先于合并请求');
  }
});

test('lite 合并：改动文件数或行数超过阈值时须带独立复审结论；纯文档不计', () => {
  const many = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`src/m${i}.ts`, 'export const v = 1;\n']));
  const big = { 'src/big.ts': 'export const v = 1;\n'.repeat(301) };
  const docs = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`docs/d${i}.md`, '说明\n'.repeat(50)]));
  for (const [files, need] of [[many, true], [big, true], [docs, false]]) {
    const { root, head } = litePr(files);
    const res = mergePr({ root, pr: '7', gh: mergedPrGh(ciView(head)) });
    assert.equal(res.ok, !need, res.problems.join('\n'));
  }
});

test('lite 合并：--review 须写明复审者与通过结论并配 --review-commit，缺值、读到下一个选项、写着不通过都报错', () => {
  const args = parseMergeArgs(['7', '--review', 'sonnet：通过', '--review-commit', H40]);
  assert.equal(args.review, 'sonnet：通过');
  assert.equal(args.reviewCommit, H40);
  for (const bad of [['7', '--review', ' '], ['7', '--review'], ['7', '--review', '--update'], ['7', '--review', '没有冒号'], ['7', '--review', 'codex：不通过'],
    ['7', '--review', 'codex：通过'], ['7', '--review-commit', H40], ['7', '--review', 'codex：通过', '--review-commit', '--update'],
    ['7', '--review', 'codex：通过', '--review-commit', 'abc1234'], ['7', '--review', 'codex：通过', '--review-commit', 'HEAD']]) {
    assert.throws(() => parseMergeArgs(bad), /--review/, bad.join(' '));
  }
  assert.equal(parseMergeArgs(['7']).review, undefined);
});

test('lite 合并：复审结论绑定被审提交，之后又有代码提交时不认，只追加文档的可沿用', () => {
  const { root, head } = litePr({ 'engineering.config.json': JSON.stringify({ base: 'main', mode: 'lite', testCommand: 'node pass.mjs' }) });
  write(root, 'src/late.ts', 'export const late = 1;\n');
  commitAll(root, '复审之后又改了代码');
  const late = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const stale = mergePr({ root, pr: '7', gh: mergedPrGh(ciView(late)), review: 'codex：通过', reviewCommit: head });
  assert.equal(stale.ok, false);
  assert.ok(stale.problems.some((p) => p.includes('重新复审')), stale.problems.join('\n'));
  const missing = mergePr({ root, pr: '7', gh: mergedPrGh(ciView(late)), review: 'codex：通过' });
  assert.equal(missing.ok, false);
  write(root, 'docs/note.md', '补充说明\n');
  commitAll(root, '只加文档');
  const docs = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const ok = mergePr({ root, pr: '7', gh: mergedPrGh(ciView(docs)), review: 'codex：通过', reviewCommit: late });
  assert.equal(ok.ok, true, ok.problems.join('\n'));
});

test('lite 合并：被配置成文档的结构性敏感路径（.github/、规则文件）仍要求复审；复审结论记在 PR 评论里，rebase 同样留痕', () => {
  const { root, head } = litePr({ '.github/PULL_REQUEST_TEMPLATE.md': '模板\n' });
  const res = mergePr({ root, pr: '7', gh: mergedPrGh(ciView(head)) });
  assert.equal(res.ok, false, '.github 下的 md 即使匹配 reviewIgnore 也要复审');
  const gh = mergedPrGh(ciView(head));
  const rebase = mergePr({ root, pr: '7', gh, method: 'rebase', review: 'codex：通过', reviewCommit: head });
  assert.equal(rebase.ok, true, 'rebase 也能合并：复审结论记在 PR 评论里，不依赖合并提交正文');
  assert.ok(gh.calls.some((a) => a[0] === 'pr' && a[1] === 'comment'));
});

test('config：commentMode 默认随模式（lite 关、strict 开）；新装模板只改 mode 即恢复注释检查；strict 下 fullTests ci 配 pre-push 报错时给出切换指引', () => {
  const tpl = JSON.parse(fs.readFileSync(new URL('../templates/engineering.config.json', import.meta.url), 'utf8'));
  assert.equal(tpl.rules.commentMode, undefined, '模板不写死 commentMode，免得切到 strict 后仍关着');
  assert.equal(normalizeConfig(tpl).commentMode, 'off');
  const strict = structuredClone(tpl);
  strict.modules.gate.mode = 'strict';
  assert.equal(normalizeConfig(strict).commentMode, 'header+exports');
  assert.equal(normalizeConfig({ mode: 'lite' }).commentMode, 'off');
  assert.equal(normalizeConfig({ mode: 'lite', commentMode: 'header' }).commentMode, 'header', '显式写了就按写的');
  assert.equal(toProfile({ mode: 'lite' }).rules.commentMode, undefined, '写回新格式时不把 lite 的默认值固化');
  const ci = structuredClone(tpl);
  Object.assign(ci.modules.gate, { mode: 'strict', fullTests: 'ci', ciRunner: 'github-hosted', reviewFlow: 'pre-push' });
  assert.throws(() => normalizeConfig(ci), /从 lite 切到 strict/);
});

test('lite 合并：复审结论只认显式“通过”，待定、未完成、停止合并等都拒绝', () => {
  for (const ok of ['codex：通过', 'sonnet: pass', 'codex：PASS', 'product-dev:code-reviewer：通过', 'external:codex: pass']) assert.equal(parseMergeArgs(['7', '--review', ok, '--review-commit', H40]).review, ok);
  assert.throws(() => parseMergeArgs(['7', '--review', 'codex\n伪造：通过', '--review-commit', H40]), /单行/);
  for (const bad of ['codex：待复核', 'codex：未完成', 'codex：暂停合并', 'codex：有中级问题', 'codex：通过？待定', 'codex：通过，测试通过但复审还在进行', 'codex：通过了一半']) {
    assert.throws(() => parseMergeArgs(['7', '--review', bad, '--review-commit', H40]), /--review/, bad);
  }
});

test('lite 合并：排队入口在取锁、更新远端之前就校验复审参数，不合格时不调用 gh', () => {
  const { root, head } = litePr({ 'src/feature.ts': 'export const feature = 1;\n' });
  for (const bad of [{ review: 'codex：待定', reviewCommit: head }, { review: 'codex：通过' }, { review: 'codex：通过', reviewCommit: head.slice(0, 7) }]) {
    const gh = mergedPrGh(ciView(head));
    const res = mergeWithUpdate({ root, pr: '7', gh, ...bad });
    assert.equal(res.ok, false, JSON.stringify(bad));
    assert.equal(gh.calls.length, 0, `参数不合格时不能调用 gh：${JSON.stringify(bad)}`);
  }
});

test('lite 合并：被审提交须是完整提交号，分支名、HEAD、短号都不认', () => {
  const { root, head } = litePr({ '.github/workflows/ci.yml': 'name: ci\n' });
  for (const ref of ['HEAD', 'feat', head.slice(0, 12)]) {
    const res = mergePr({ root, pr: '7', gh: mergedPrGh(ciView(head)), review: 'codex：通过', reviewCommit: ref });
    assert.equal(res.ok, false, ref);
  }
});

test('lite 合并：复审之后把结构性敏感文件改名移走（被识别为改名）也不沿用旧结论', () => {
  const { root, head } = litePr({ '.github/NOTES.md': '说明\n'.repeat(20), 'src/feature.ts': 'export const feature = 1;\n' }, { reviewIgnore: ['**/*.md'] });
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  execFileSync('git', ['mv', '.github/NOTES.md', 'docs/NOTES.md'], { cwd: root });
  commitAll(root, '移走 .github 下的 md');
  const late = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const res = mergePr({ root, pr: '7', gh: mergedPrGh(ciView(late)), review: 'codex：通过', reviewCommit: head });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('重新复审')), res.problems.join('\n'));
});

test('config：配置互转保留 commentMode 是否显式写过（lite 显式 off 保留，lite 缺省不固化）', () => {
  assert.equal(toProfile({ mode: 'lite', commentMode: 'off' }).rules.commentMode, 'off', '显式写的 off 保留');
  assert.equal(toProfile({ mode: 'lite' }).rules.commentMode, undefined);
  assert.equal(toProfile({ mode: 'strict' }).rules.commentMode, undefined, 'strict 缺省同样不固化');
  assert.equal(toProfile({ mode: 'strict', commentMode: 'header+exports' }).rules.commentMode, 'header+exports');
  assert.ok(!Object.hasOwn(toFlat({ profile: 2, modules: { gate: { mode: 'strict' } } }), 'commentMode'));
  const liteProfile = { profile: 2, modules: { gate: { mode: 'lite' } } };
  assert.ok(!Object.hasOwn(toFlat(liteProfile), 'commentMode'), 'lite 缺省得到的 off 不写成显式值');
  assert.equal(toFlat({ profile: 2, modules: { gate: { mode: 'lite' } }, rules: { commentMode: 'off' } }).commentMode, 'off');
});

test('lite 合并：复审之后改了被配置成文档的结构性敏感文件，不沿用旧结论', () => {
  // 基准上的配置把所有 md 都当文档：.github 下的 md 按配置算文档，按结构性敏感路径仍要复审
  const { root, head } = litePr({ 'src/feature.ts': 'export const feature = 1;\n' }, { reviewIgnore: ['**/*.md'] });
  write(root, '.github/PULL_REQUEST_TEMPLATE.md', '复审之后改的模板\n');
  commitAll(root, '改 .github 下的 md');
  const late = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const res = mergePr({ root, pr: '7', gh: mergedPrGh(ciView(late)), review: 'codex：通过', reviewCommit: head });
  assert.equal(res.ok, false);
  assert.ok(res.problems.some((p) => p.includes('重新复审')), res.problems.join('\n'));
});

/**
 * 排队合并的夹具：lite 的 PR 仓库加一个本地 bare 远端（main 与 refs/pull/7/head）。
 * behind 为真时远端主干再前进一步，PR 落后：没有更新前的核对，排队入口就会去调 update-branch。
 */
function liteQueuedPr({ files = { 'src/feature.ts': 'export const feature = 1;\n' }, config = {}, behind = false } = {}) {
  const { root, head } = litePr(files, config);
  const remote = tmpDir('ekit-lite-bare-');
  repoGit(remote, ['init', '--bare', '-q', '-b', 'main']);
  repoGit(root, ['remote', 'add', 'origin', remote]);
  repoGit(root, ['push', '-q', 'origin', 'main', 'feat:refs/pull/7/head']);
  if (behind) {
    repoGit(root, ['switch', '-q', 'main']);
    write(root, 'upstream.txt', '主干前进\n');
    commitAll(root, '主干前进');
    repoGit(root, ['push', '-q', 'origin', 'main']);
    repoGit(root, ['switch', '-q', 'feat']);
  }
  return { root, head, remote };
}
/** 在 PR 分支上再提交一次并推到远端的 PR 引用，返回新的最终提交。 */
function pushLater(root, rel, text, msg) {
  write(root, rel, text);
  commitAll(root, msg);
  repoGit(root, ['push', '-q', 'origin', 'feat:refs/pull/7/head', '--force']);
  return repoGit(root, ['rev-parse', 'HEAD']).trim();
}

test('lite 排队合并：复审结论绑不上当前 PR 头时，在更新远端、调用 gh merge 之前就失败，不产生推送或合并', () => {
  const stale = (root) => ({ headNow: pushLater(root, 'src/late.ts', 'export const late = 1;\n', '复审之后又改了代码'), why: /重新复审/ });
  const sensitiveDoc = (root) => ({ headNow: pushLater(root, '.github/PULL_REQUEST_TEMPLATE.md', '复审之后改的模板\n', '改 .github 下的 md'), why: /重新复审/ });
  const cases = [
    ['被审提交本地找不到', () => ({ headNow: null, why: /本地找不到被审提交/, reviewCommit: 'a'.repeat(40) }), {}],
    ['被审提交之后有代码改动', stale, {}],
    ['被审提交之后改了 .github 下被配置成文档的 md', sensitiveDoc, { reviewIgnore: ['**/*.md'] }],
  ];
  for (const [label, later, config] of cases) {
    const { root, head, remote } = liteQueuedPr({ behind: true, config });
    const { headNow, why, reviewCommit = head } = later(root);
    const remoteHead = repoGit(remote, ['rev-parse', 'refs/pull/7/head']).trim();
    const remoteMain = repoGit(remote, ['rev-parse', 'refs/heads/main']).trim();
    const gh = mergedPrGh(ciView(headNow ?? head));
    const res = mergeWithUpdate({ root, pr: '7', gh, review: 'codex：通过', reviewCommit });
    assert.equal(res.ok, false, label);
    const text = res.problems.join('\n');
    assert.match(text, /（排队更新之前核对）/, `${label}：${text}`);
    assert.match(text, why, `${label}：${text}`);
    // 只读了 PR 状态：没有 update-branch、评论或合并请求
    assert.ok(gh.calls.every((a) => a[0] === 'pr' && a[1] === 'view'), `${label}：${JSON.stringify(gh.calls)}`);
    // 远端的 PR 引用和主干原样不动，临时引用与队列锁都已清理
    assert.equal(repoGit(remote, ['rev-parse', 'refs/pull/7/head']).trim(), remoteHead, label);
    assert.equal(repoGit(remote, ['rev-parse', 'refs/heads/main']).trim(), remoteMain, label);
    assert.equal(repoGit(root, ['for-each-ref', 'refs/engineering-gate/merge-queue']).trim(), '', `${label}：临时引用未清理`);
    assert.deepEqual(heldLocks(root), [], label);
  }
});

test('lite 排队合并：复审结论能绑定当前 PR 头（被审提交就是最终提交，或之后只追加文档）时继续往下走并合并', () => {
  for (const later of [false, true]) {
    const { root, head } = liteQueuedPr();
    const headNow = later ? pushLater(root, 'docs/note.md', '补充说明\n', '只加文档') : head;
    const gh = mergedPrGh(ciView(headNow));
    const res = mergeWithUpdate({ root, pr: '7', gh, review: 'codex：通过', reviewCommit: head });
    assert.equal(res.ok, true, res.problems.join('\n'));
    const merge = mergeCall(gh);
    assert.ok(merge && merge.includes(headNow), '绑定通过后才发出合并请求，并绑定最终提交');
    const comment = gh.calls.find((a) => a[0] === 'pr' && a[1] === 'comment');
    assert.match(comment[comment.indexOf('--body') + 1], new RegExp(`独立复审：codex：通过（被审提交 ${head}）`));
    assert.ok(gh.calls.indexOf(comment) < gh.calls.indexOf(merge), '复审留痕先于合并请求');
  }
});

test('lite 排队合并：PR 落后主干时，复审通过后干净更新分支，复审结论沿用到更新后的新提交再合并', () => {
  const { root, head, remote } = liteQueuedPr({ behind: true });
  let current = head;
  let newHeadReads = 0;
  let newHeadGreenAt = null;
  const ok = () => ({ status: 0, stdout: '', stderr: '' });
  // 旧头的 CI 一直是绿的；更新后的新头先待定两次读取再转绿：合并只能在新头转绿之后发出
  const gh = ciGh(() => {
    if (current === head) return ciView(head, [greenCheck]);
    if (++newHeadReads <= 2) return ciView(current, [pendingCheck]);
    newHeadGreenAt ??= gh.calls.length - 1;
    return ciView(current, [greenCheck]);
  }, {
    // GitHub 的 update-branch：把主干干净合进 PR 分支，PR 引用前进到新的合并提交
    api: () => {
      repoGit(root, ['merge', '-q', '--no-ff', '--no-edit', 'main']);
      repoGit(root, ['push', '-q', 'origin', 'feat:refs/pull/7/head']);
      current = repoGit(root, ['rev-parse', 'HEAD']).trim();
      return ok();
    },
    merge: ok,
    comment: ok,
  });
  const clock = ciClock();
  const res = mergeWithUpdate({ root, pr: '7', gh, review: 'codex：通过', reviewCommit: head, ...clock });
  assert.equal(res.ok, true, res.problems.join('\n'));
  assert.ok(clock.sleeps.length >= 1, '新头 CI 待定时等待过');
  assert.notEqual(current, head, '分支已更新到新的合并提交');
  assert.equal(repoGit(remote, ['rev-parse', 'refs/pull/7/head']).trim(), current);
  const update = gh.calls.find((a) => a[0] === 'api');
  assert.ok(update.includes('expected_head_sha=' + head), '更新请求只针对读过的旧头');
  const merge = mergeCall(gh);
  assert.ok(merge.includes(current) && !merge.includes(head), '合并请求绑定更新后的新提交');
  const comment = gh.calls.find((a) => a[0] === 'pr' && a[1] === 'comment');
  assert.match(comment[comment.indexOf('--body') + 1], new RegExp(`独立复审：codex：通过（被审提交 ${head}）`), '留痕仍记录原被审提交');
  assert.ok(gh.calls.indexOf(update) < gh.calls.indexOf(comment) && gh.calls.indexOf(comment) < gh.calls.indexOf(merge), '先更新，再留痕，再合并');
  assert.ok(newHeadGreenAt !== null && gh.calls.indexOf(merge) > newHeadGreenAt, '新头先待定后转绿，合并请求在转绿的读取之后才发出');
  assert.deepEqual(heldLocks(root), []);
});

test('hooks：拒绝直接合并时的提示给出成对的 --review 与 --review-commit', () => {
  const { dir } = makeLiteRepo('lite');
  const res = spawnSync(process.execPath, [HOOK_PRE_BASH], { input: JSON.stringify({ cwd: dir, tool_name: 'Bash', tool_input: { command: 'gh pr merge 12' } }), encoding: 'utf8' });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /--review "[^"]*" --review-commit/);
});
