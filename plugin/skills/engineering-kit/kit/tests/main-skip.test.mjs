// main 推送复用 PR 检查的判定与命令行协议。所有 gh 响应按请求路径注入。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { ciStatus } from '../gate/lib.mjs';
import { tmpDir, write } from './helpers.mjs';

const script = fileURLToPath(new URL('../gate/main-skip.mjs', import.meta.url));
const repo = 'sample/product';
const sha = '12ab'.repeat(10);
const head = '34cd'.repeat(10);
const tree = '56ef'.repeat(10);
const commitPath = `repos/${repo}/commits`;
const merged = `${commitPath}/${sha}`;
const reviewed = `${commitPath}/${head}`;
const pulls = `${merged}/pulls`;
const runs = `${reviewed}/check-runs?per_page=100`;
const statusPath = `${reviewed}/status`;
const pr = { number: 42, merged_at: '2026-11-29T12:00:00Z', base: { ref: 'main' }, merge_commit_sha: sha, head: { sha: head } };
const check = (name, conclusion = 'success', status = 'completed') => ({ name, status, conclusion });
const checks = (...items) => items.map((item) => JSON.stringify(item)).join('\n');
const commit = (treeSha) => JSON.stringify({ commit: { tree: { sha: treeSha } } });

function responses(overrides = {}) {
  return {
    [pulls]: JSON.stringify([pr]), [merged]: commit(tree), [reviewed]: commit(tree),
    [runs]: checks(check('linux'), check('windows'), check('metrics', 'neutral')),
    [statusPath]: JSON.stringify([{ statuses: [] }]),
    ...overrides,
  };
}

// 此函数也装入 CLI 子进程；未声明的查询一律失败。
function fakeGh(args, replies) {
  const endpoint = args.find((arg) => Object.hasOwn(replies, arg));
  if (args[0] !== 'api' || !endpoint) return { status: 1, stdout: '', stderr: `未知查询 ${args.join(' ')}` };
  const reply = replies[endpoint];
  return typeof reply === 'string' ? { status: 0, stdout: reply, stderr: '' } : reply;
}

async function decide(overrides, required = ['linux', 'windows'], calls = []) {
  const { decideMainSkip } = await import('../gate/main-skip.mjs');
  const replies = responses(overrides);
  const gh = (args) => {
    calls.push(args);
    return fakeGh(args, replies);
  };
  return decideMainSkip({ sha, repo, require: required, gh });
}

function singleLine(reason) {
  assert.match(reason, /\p{Script=Han}/u, '原因应包含中文说明');
  assert.doesNotMatch(reason, /[\r\n]/);
}

function explainsSkip(reason) {
  singleLine(reason);
  assert.match(reason, /(?:PR\s*#?\s*|#)42\b/i);
  assert.ok(reason.includes(sha.slice(0, 7)) && reason.includes(head.slice(0, 7)), reason);
  assert.match(reason, /树|tree/i);
  assert.match(reason, /检查|CI/);
}

test('B10：唯一已合并 PR、同树且检查满足要求时跳过', async () => {
  const result = await decide();
  assert.equal(result.skip, true, result.reason);
  assert.equal(result.pr, pr.number);
  assert.equal(result.headSha, head);
  explainsSkip(result.reason);
});

test('B10：查询对应 PR 时声明 GitHub JSON 格式，分页读取 PR 头的所有检查', async () => {
  const calls = [];
  const result = await decide({}, [], calls);
  assert.equal(result.skip, true, result.reason);
  const prArgs = calls.find((args) => args.includes(pulls));
  assert.match(prArgs.join(' '), /(?:-H|--header)[= ]+Accept:\s*application\/vnd\.github\+json/i);
  const checkArgs = calls.find((args) => args.includes(runs));
  assert.ok(checkArgs.includes('--paginate'));
  assert.match(checkArgs.join(' ').replace(/\s/g, ''), /--jq=?\.check_runs\[\]\|\{name,status,conclusion\}/);
});

const prList = (...entries) => ({ [pulls]: JSON.stringify(entries) });
const runList = (...entries) => ({ [runs]: checks(...entries) });
const negatives = [
  ['找不到对应 PR', prList(), /PR|拉取请求/i],
  ['有两个符合条件的 PR', prList(pr, { ...pr, number: 43 }), /唯一|多个|两|2|数量/],
  ['PR 尚未合并', prList({ ...pr, merged_at: null }), /合并|PR/i],
  ['合并提交号不符', prList({ ...pr, merge_commit_sha: head }), /提交|匹配|对应|合并/],
  ['PR 基准分支不是 main', prList({ ...pr, base: { ref: 'release/1' } }), /main|基准|分支/i],
  ['缺少 PR 编号', prList({ ...pr, number: undefined }), /编号|number|PR|字段/i],
  ['缺少 PR 头提交', prList({ ...pr, head: {} }), /提交|head|字段|PR/i],
  ['两个提交的树不同', { [reviewed]: commit('9'.repeat(40)) }, /树|tree/i],
  ['两个响应都缺少树号', { [merged]: commit(), [reviewed]: commit() }, /树|tree|字段/i],
  ['检查列表为空', runList(), /检查|check|CI/i],
  ['有失败的非必需检查', runList(check('linux'), check('windows'), check('lint', 'failure')), /lint|失败|failure/i],
  ['有进行中的非必需检查', runList(check('linux'), check('windows'), check('lint', null, 'in_progress')), /lint|进行|完成|in_progress/i],
  ['检查缺少结论', runList(check('linux'), { name: 'windows', status: 'completed' }), /windows|检查|结论|conclusion/i],
  ['检查缺少运行状态', runList(check('linux'), { name: 'windows', conclusion: 'success' }), /windows|检查|状态|完成|status/i],
  ['检查缺少名字', runList(check('linux'), check('windows'), { status: 'completed', conclusion: 'success' }), /检查|名称|名字|name|字段/i],
  ['第二项必需检查缺失', runList(check('linux')), /windows|必需|缺少|缺失/i],
  ['必需检查只有 neutral 结论', runList(check('linux'), check('windows', 'neutral')), /windows|必需|neutral/i],
];

for (const [name, overrides, why] of negatives) {
  test(`B10：${name}时不跳过`, async () => {
    const result = await decide(overrides);
    assert.equal(result.skip, false);
    singleLine(result.reason);
    assert.match(result.reason, why);
    if (name === '找不到对应 PR') {
      assert.equal(result.pr, null);
      assert.equal(result.headSha, null);
    }
  });
}

test('升级核实 M6：未点名检查时至少要有一个成功的 CheckRun', async () => {
  for (const conclusion of ['skipped', 'neutral']) {
    const result = await decide({ ...runList(check('unit', conclusion)),
      [statusPath]: JSON.stringify([{ statuses: [{ context: 'lint', state: 'success' }] }]) }, []);
    assert.equal(result.skip, false, result.reason);
    assert.match(result.reason, /没有成功/);
  }
});

const failure = { status: 1, stdout: '', stderr: 'API 查询失败\n请重试' };
for (const [stage, endpoint] of [['关联 PR', pulls], ['main 提交', merged], ['PR 头提交', reviewed], ['检查列表', runs]]) {
  test(`B10：${stage}查询失败时返回原因并照常全量`, async () => {
    const result = await decide({ [endpoint]: failure });
    assert.equal(result.skip, false);
    singleLine(result.reason);
    assert.match(result.reason, /失败|错误|无法|查询|API/i);
  });
}

test('B10：gh 返回不可解析的检查行时不跳过', async () => {
  const result = await decide({ [runs]: checks(check('linux'), check('windows')) + '\n{' });
  assert.equal(result.skip, false);
  singleLine(result.reason);
  assert.match(result.reason, /解析|JSON|检查|格式|查询/i);
});

test('B10：gh 抛出查询异常时仍返回不跳过', async () => {
  const { decideMainSkip } = await import('../gate/main-skip.mjs');
  const gh = () => { throw new Error('无法启动 gh'); };
  const result = await decideMainSkip({ sha, repo, require: [], gh });
  assert.equal(result.skip, false);
  singleLine(result.reason);
  assert.match(result.reason, /gh|查询|失败|错误|无法/i);
});

test('B10：同名必需检查只有 neutral 和 skipped、缺少 success 时不跳过', async () => {
  const result = await decide(runList(check('linux', 'neutral'), check('linux', 'skipped'), check('windows')));
  assert.equal(result.skip, false, result.reason);
  singleLine(result.reason);
  assert.match(result.reason, /linux/);
  assert.match(result.reason, /没有成功/);
});

test('R3 C-M4：同一必需检查只有 skipped 时主干不跳过、PR 合并也拒绝', async () => {
  const required = ['windows'];
  const runs = [check('windows', 'skipped')];
  const main = await decide(runList(...runs), required);
  assert.equal(main.skip, false, main.reason);
  singleLine(main.reason);
  assert.match(main.reason, /windows/);
  assert.match(main.reason, /没有成功/);
  const pr = ciStatus(runs.map((run) => ({ ...run, __typename: 'CheckRun' })), required);
  assert.match(pr.problems.join(' '), /必需检查没有成功.*windows.*SKIPPED/i);
});

function cli(args, overrides) {
  assert.ok(fs.existsSync(script), '规格 2.2 的 gate/main-skip.mjs 缺失');
  const cwd = tmpDir('ekit-main-skip-');
  const output = path.join(cwd, 'output');
  write(cwd, 'output', 'earlier=preserved\n');
  // 只在这个子进程替换 spawnSync；清空 PATH 保证不会调用宿主的 gh。
  write(cwd, 'gh-fixture.cjs', [
    "const cp = require('node:child_process');",
    `const replies = ${JSON.stringify(responses(overrides))};`,
    fakeGh.toString(),
    "cp.spawnSync = (exe, args) => exe === 'gh' ? fakeGh(args, replies) : {status: 1, stderr: '未注入命令', stdout: ''};",
    "require('node:module').syncBuiltinESMExports();",
  ].join('\n'));
  const result = spawnSync(process.execPath, ['--require', path.join(cwd, 'gh-fixture.cjs'), script, ...args], {
    cwd, encoding: 'utf8', env: { ...process.env, PATH: '', GITHUB_OUTPUT: output },
  });
  assert.ifError(result.error);
  return { ...result, output: fs.readFileSync(output, 'utf8') };
}

const args = ['--sha', sha, '--repo', repo, '--require', 'linux,windows'];
for (const [name, overrides, skip, why] of [
  ['满足条件', {}, true, /树|tree/i],
  ['逗号分隔的第二个必需检查缺失', runList(check('linux')), false, /windows|必需|缺少|缺失/i],
  ['gh 失败', { [pulls]: failure }, false, /查询|失败|错误|无法/i],
]) {
  test(`B10：CLI 在${name}时退出 0 并追加单行输出`, () => {
    const result = cli(args, overrides);
    assert.equal(result.status, 0, result.stderr);
    const lines = result.output.trimEnd().split(/\r?\n/);
    assert.equal(lines.shift(), 'earlier=preserved');
    assert.equal(lines.length, 2);
    assert.ok(lines.includes(`skip=${skip}`));
    const reasonLine = lines.find((line) => line.startsWith('reason='));
    assert.ok(reasonLine, result.output);
    const reason = reasonLine.slice('reason='.length);
    singleLine(reason);
    assert.match(reason, why);
    assert.match(result.stdout, why);
    if (skip) {
      explainsSkip(reason);
      explainsSkip(result.stdout.trim().replace(/\s+/g, ' '));
    }
  });
}

test('B10：CLI 参数缺少 sha 时退出非零', () => {
  const result = cli(['--repo', repo], {});
  assert.notEqual(result.status, null);
  assert.notEqual(result.status, 0);
});

test('C-M1：提交状态跨页失败、等待或出错时照常全量', async () => {
  for (const state of ['failure', 'pending', 'error']) {
    const pages = [{ statuses: [{ context: 'first', state: 'success' }] }, { statuses: [{ context: 'external', state }] }];
    const calls = [];
    const result = await decide({ [statusPath]: JSON.stringify(pages) }, [], calls);
    assert.equal(result.skip, false);
    assert.ok(result.reason.includes('external') && result.reason.includes(state), result.reason);
    assert.ok(calls.some((args) => args.includes(statusPath) && args.includes('--paginate')));
  }
});

test('C-M1：提交状态查询失败或缺少状态列表时照常全量', async () => {
  for (const reply of [failure, '{}', '[]']) {
    const result = await decide({ [statusPath]: reply });
    assert.equal(result.skip, false);
    singleLine(result.reason);
  }
});

test('C-M1：无提交状态及全部成功时分别报告两类证据数量', async () => {
  for (const statuses of [[], [{ state: 'success', context: 'external' }]]) {
    const result = await decide({ [statusPath]: JSON.stringify([{ statuses }]) });
    assert.equal(result.skip, true, result.reason);
    assert.match(result.reason, /3 项 CheckRun/);
    assert.ok(result.reason.includes(statuses.length + ' 项提交状态'), result.reason);
  }
});

test('必需检查仅 skipped 时不跳过，success 时仍跳过，非必需检查 skipped 仍放行', async () => {
  const skippedReq = await decide(runList(check('linux'), check('windows', 'skipped')));
  assert.equal(skippedReq.skip, false, skippedReq.reason);
  singleLine(skippedReq.reason);
  assert.match(skippedReq.reason, /windows/);
  assert.match(skippedReq.reason, /没有成功/);

  const okWithOptSkipped = await decide(runList(check('linux'), check('windows'), check('optional', 'skipped'), check('metrics', 'neutral')));
  assert.equal(okWithOptSkipped.skip, true, okWithOptSkipped.reason);

  const dupWithSuccess = await decide(runList(check('linux', 'skipped'), check('linux', 'success'), check('windows')));
  assert.equal(dupWithSuccess.skip, true, dupWithSuccess.reason);
});
