// B2/B3/B7：真实登记入口、PR 锁和协议执行器。所有仓库与产物由 tmpDir 回收。
import assert from 'node:assert/strict';
import childProcess, { fork } from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as lib from '../gate/lib.mjs';
import { roundState } from '../gate/review-rounds.mjs';
import { ciCli, ciCliCommand, ciPrRepo, ciReviewOptions, ciView, featureRepo, finding,
  greenCheck, heldLocks, pendingCheck, tmpDir } from './helpers.mjs';

const record = (root, kind = 'code') => path.join(root, '.git', 'engineering-gate', 'pr', '7', kind + '.json');
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
function reviewArgs(root, head, flags = [], verdict = 'pass') {
  const data = verdict === 'pass' ? {} : { verdict: 'fail', findings: [finding()] };
  const opts = ciReviewOptions(root, head, 'code', data);
  const args = [verdict, ...flags, '--pr', '7', '--kind', 'code', '--reviewer', opts.reviewer,
    '--report', opts.reportPath, '--summary', opts.summary];
  if (verdict === 'accept') args.push('--user-decision', '负责人已接受本项风险');
  return args;
}

for (const verdict of ['pass', 'fail', 'accept']) {
  test('B2：' + verdict + ' 在锁外等 CI，绿灯后锁内复查并写记录', () => {
    const { root, head } = ciPrRepo();
    const cli = ciCli(root, 'review', reviewArgs(root, head, ['--wait-ci'], verdict),
      [ciView(head, [pendingCheck]), ciView(head)]);
    assert.equal(cli.status, 0, cli.message);
    assert.ok(cli.calls.filter((c) => c.args[1] === 'view' && !c.locks.length).length >= 2);
    assert.ok(cli.calls.some((c) => c.args[1] === 'view' && c.locks.includes('pr-7')));
    assert.equal(json(record(root)).headSha, head);
    assert.equal(json(record(root)).verdict, verdict);
  });
}

test('B2：登记不带 wait-ci 时立即拒绝进行中的检查', () => {
  const { root, head } = ciPrRepo();
  const cli = ciCli(root, 'review', reviewArgs(root, head), [ciView(head, [pendingCheck]), ciView(head)]);
  assert.equal(cli.status, 1, cli.message);
  assert.match(cli.message, /unit/);
  assert.equal(cli.calls.length, 1);
  assert.equal(fs.existsSync(record(root)), false);
});

test('B2：开始登记前被审提交已过期，首次查询拒绝且不取 PR 锁', () => {
  const { root, head } = ciPrRepo();
  const moved = 'b'.repeat(40);
  const cli = ciCli(root, 'review', reviewArgs(root, head, ['--wait-ci']), [ciView(moved)]);
  assert.equal(cli.status, 1);
  for (const sha of [head, moved]) assert.ok(cli.message.includes(sha.slice(0, 12)), cli.message);
  assert.ok(cli.calls.length && cli.calls.every((c) => !c.locks.includes('pr-7')));
  assert.equal(fs.existsSync(record(root)), false);
});

test('B2：登记等待发现新提交，输出两个 SHA 并且不写记录', () => {
  const { root, head } = ciPrRepo();
  const moved = 'd'.repeat(40);
  const cli = ciCli(root, 'review', reviewArgs(root, head, ['--wait-ci=2']),
    [ciView(head, [pendingCheck]), ciView(moved)]);
  assert.equal(cli.status, 1);
  for (const sha of [head, moved]) assert.ok(cli.message.includes(sha.slice(0, 12)), cli.message);
  assert.equal(fs.existsSync(record(root)), false);
});

test('B2：登记等待已绿但锁内检查失败时不写记录', () => {
  const { root, head } = ciPrRepo();
  const cli = ciCli(root, 'review', reviewArgs(root, head, ['--wait-ci']), [ciView(head)],
    { lockedView: ciView(head, [{ ...greenCheck, conclusion: 'FAILURE' }]) });
  assert.equal(cli.status, 1);
  assert.match(cli.message, /unit/);
  assert.equal(fs.existsSync(record(root)), false);
});

test('B2：defer 拒绝 wait-ci', () => {
  const { root, head } = ciPrRepo();
  const cli = ciCli(root, 'review', ['defer', '--pr', '7', '--kind', 'consistency', '--reason', '本周巡检', '--wait-ci'], [ciView(head)]);
  assert.notEqual(cli.status, 0);
  assert.match(cli.message, /wait-ci/);
  assert.equal(fs.existsSync(record(root, 'consistency')), false);
});

test('B7：登记草稿提示 gh pr ready，不报 CI 未通过', () => {
  const { root, head } = ciPrRepo();
  const cli = ciCli(root, 'review', reviewArgs(root, head), [ciView(head, [], { isDraft: true })]);
  assert.equal(cli.status, 1);
  assert.match(cli.message, /草稿.*gh pr ready 7/);
  assert.doesNotMatch(cli.message, /CI 未通过|没有任何 CI 检查/);
  assert.equal(fs.existsSync(record(root)), false);
});

test('B3：登记默认等待上限为六万毫秒', () => {
  assert.equal(lib.REGISTER_LOCK_WAIT_MS, 60000);
});

test('B3：活持有者释放后 waitMs 内取到 PR 锁', async () => {
  const { root } = ciPrRepo();
  const dir = tmpDir('ekit-lock-wait-');
  const script = path.join(dir, 'holder.mjs');
  const signal = path.join(dir, 'start');
  const libUrl = new URL('../gate/lib.mjs', import.meta.url).href;
  fs.writeFileSync(script, [
    'import fs from "node:fs";',
    'import { withPrLock } from ' + JSON.stringify(libUrl) + ';',
    'withPrLock(process.argv[2], "7", () => {',
    '  const cell = new Int32Array(new SharedArrayBuffer(4));',
    '  process.send("locked");',
    '  const end = Date.now() + 15000;',
    '  while (!fs.existsSync(process.argv[3]) && Date.now() < end) Atomics.wait(cell, 0, 0, 10);',
    '  Atomics.wait(cell, 0, 0, 100);',
    '});',
  ].join('\n'));
  const worker = fork(script, [root, signal], { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  const finished = once(worker, 'exit');
  const originalSpawn = childProcess.spawnSync;
  try {
    const [message] = await Promise.race([once(worker, 'message'), finished]);
    assert.equal(message, 'locked');
    childProcess.spawnSync = (command, args, opts) => {
      const r = originalSpawn(command, args, opts);
      if (command === 'git' && String(r.stdout).includes('"pid":' + worker.pid)) fs.writeFileSync(signal, '已读到持有者');
      return r;
    };
    syncBuiltinESMExports();
    assert.equal(lib.withPrLock(root, '7', () => '已接手', { waitMs: 2000 }), '已接手');
    assert.ok(fs.existsSync(signal), '竞争者确实读到了活进程持有的锁');
  } finally {
    childProcess.spawnSync = originalSpawn;
    syncBuiltinESMExports();
    fs.writeFileSync(signal, 'done');
    const [code] = await finished;
    assert.equal(code, 0);
  }
  assert.deepEqual(heldLocks(root), []);
});

test('B3：缩短 waitMs 到点仍占用则保留原锁并抛 EK_LOCK_BUSY', () => {
  const { root } = ciPrRepo();
  lib.withLock(root, 'pr-7', () => {
    const start = performance.now();
    assert.throws(() => lib.withPrLock(root, '7', () => assert.fail('不可进入临界区'), { waitMs: 180 }),
      (e) => e.code === 'EK_LOCK_BUSY');
    assert.ok(performance.now() - start >= 180, '没有等到给定的截止时间');
    assert.deepEqual(heldLocks(root), ['pr-7']);
  }, 'PR 登记锁');
});

function protocolExecutor() {
  const fs = require('node:fs');
  const path = require('node:path');
  const req = JSON.parse(fs.readFileSync(0, 'utf8'));
  const raw = process.env.EK_EXTERNAL_REVIEW_RAW_DIR;
  fs.mkdirSync(raw, { recursive: true });
  const barrier = process.env.TEST_BARRIER;
  const role = req.review.kind;
  if (barrier) {
    fs.writeFileSync(path.join(barrier, role + '.json'), JSON.stringify({ raw, cwd: process.cwd() }));
    const peer = role === 'code' ? 'consistency.json' : 'held';
    const end = Date.now() + 20000;
    while (!fs.existsSync(path.join(barrier, peer))) {
      if (Date.now() > end) throw new Error('并行登记未到达同步点 ' + peer);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  const problem = { severity: 'medium', file: 'src/feature.ts', line: 2,
    location: 'src/feature.ts:2', problem: '缺少输入边界校验。', trigger: '传入空数组。',
    reason: '会给调用方错误的结果。', fix: '校验空数组并补对应测试。', unresolvable: false, systemic: false, prior: null };
  const model = req.model.id;
  process.stdout.write(JSON.stringify({ version: 2, execution: { status: 'completed' },
    provenance: { executor: 'fake', requestedModel: model, actualModel: model },
    usage: { tokens: { input_tokens: 10, output_tokens: 5 }, credits: 0 },
    review: { verdict: barrier ? 'fail' : 'pass', findings: barrier ? [problem] : [], testGaps: null,
      dispositions: [], limitations: [], report: '逐项核对了被审提交、变动函数、调用方和对应测试，检查了输入校验、边界条件、失败时的返回值与错误处理，并对照需求和作者的验证输出确认影响范围。核对了同一提交上两个复审种类的报告内容和登记位置，记录对应的文件及修改依据。' } }));
}

function externalFixture(barrier) {
  const { root, head } = ciPrRepo({ externalExecutors: ['fake'], reviewers: ['external:fake'] });
  const dir = tmpDir('ekit-protocol-');
  const runner = path.join(dir, 'executor.cjs');
  const config = path.join(dir, 'local.json');
  fs.writeFileSync(runner, '(' + protocolExecutor.toString() + ')();');
  fs.writeFileSync(config, JSON.stringify({ executors: { fake: { type: 'protocol', command: [process.execPath, runner],
    defaultModel: 'fake-model', env: barrier ? { TEST_BARRIER: barrier } : {} } } }));
  const temp = tmpDir('ekit-external-tmp-');
  return { root, head, dir, env: { EK_EXTERNAL_REVIEW_CONFIG: config, TMP: temp, TEMP: temp, TMPDIR: temp } };
}

const runArgs = ['run', '--executor', 'fake', '--register', '--summary', '已核对', '--pr', '7'];

test('K-M5：外部复审报告保存后查询异常时提示补登', () => {
  const { root, head, dir, env } = externalFixture();
  const out = path.join(dir, 'run');
  const report = path.join(out, 'result', 'review.json');
  const cli = ciCli(root, 'external-review', [...runArgs, '--wait-ci', '--out-dir', out],
    [ciView(head, [pendingCheck]), {}], { env: { ...env, EK_TEST_REPORT_READY: report } });
  assert.equal(cli.status, 1, cli.message);
  assert.ok(fs.existsSync(report));
  assert.equal(fs.existsSync(record(root)), false);
  assert.match(cli.message, /等待 CI 时查询失败.*headRefOid/);
  assert.ok(cli.message.includes('register --run-dir "' + out + '"'), cli.message);
});

test('B3：两项外部复审同时运行并竞争登记，两份 fail 只计一轮', async () => {
  const barrier = tmpDir('ekit-register-barrier-');
  const { root, head, env } = externalFixture(barrier);
  const roles = ['code', 'consistency'];
  const results = await Promise.all(roles.map((kind) =>
    ciCliCommand(root, 'external-review', [...runArgs, '--kind', kind], [ciView(head)],
      { env: { ...env, EK_TEST_LOCK_BARRIER: barrier, EK_TEST_LOCK_ROLE: kind } }).run()));
  for (const res of results) assert.equal(res.status, 0, res.message);
  assert.ok(fs.existsSync(path.join(barrier, 'contender')), '后一个登记遇到仍被占用的锁');
  const [a, b] = roles.map((kind) => json(path.join(barrier, kind + '.json')));
  assert.notEqual(path.dirname(a.raw), path.dirname(b.raw));
  assert.notEqual(a.cwd, b.cwd);
  for (const kind of roles) {
    assert.equal(json(record(root, kind)).verdict, 'fail');
    assert.equal(json(record(root, kind)).headSha, head);
  }
  const history = path.join(path.dirname(record(root)), 'log.jsonl');
  const entries = fs.readFileSync(history, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  const rounds = roundState({ entries, limit: 2, closure: 'off' }).rounds;
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0].collected, true);
  assert.deepEqual(heldLocks(root), []);
});

test('B2：外部 run --register 等待失败仍保存报告并给补登命令', () => {
  const { root, head, dir, env } = externalFixture();
  const out = path.join(dir, 'run');
  const fail = ciView(head, [{ ...greenCheck, conclusion: 'FAILURE' }]);
  const run = ciCli(root, 'external-review', [...runArgs, '--wait-ci', '--kind', 'code', '--out-dir', out], [fail], { env });
  assert.notEqual(run.status, 0);
  assert.match(run.message, /unit/);
  assert.match(run.message, /register --run-dir/);
  assert.ok(fs.existsSync(path.join(out, 'result', 'review.json')));
  assert.equal(fs.existsSync(record(root)), false);
});

test('B3：登记锁占满虚拟六十秒后保留报告并提示补登', () => {
  const { root, head, dir, env } = externalFixture();
  const out = path.join(dir, 'run');
  const report = path.join(out, 'result', 'review.json');
  lib.withPrLock(root, '7', () => {
    const cli = ciCli(root, 'external-review', [...runArgs, '--out-dir', out], [ciView(head)],
      { env: { ...env, EK_TEST_PUBLISHED: report } });
    assert.notEqual(cli.status, 0);
    assert.match(cli.message, /登记锁|pr-7/);
    assert.match(cli.message, /register --run-dir/);
    assert.ok(cli.calls.filter((event) => event.retryMs).length >= 4, '四次重试推进六十秒虚拟时间');
    assert.ok(fs.existsSync(report));
    assert.equal(fs.existsSync(record(root)), false);
    assert.deepEqual(heldLocks(root), ['pr-7']);
  });
});

test('B2：外部 register 等绿补登已保存报告', () => {
  const { root, head, dir, env } = externalFixture();
  const out = path.join(dir, 'run');
  const saved = ciCli(root, 'external-review', ['run', '--executor', 'fake', '--pr', '7', '--out-dir', out], [ciView(head)], { env });
  assert.equal(saved.status, 0, saved.message);
  const done = ciCli(root, 'external-review', ['register', '--wait-ci=2', '--run-dir', out, '--pr', '7', '--summary', '已核对'],
    [ciView(head, [pendingCheck]), ciView(head)], { env });
  assert.equal(done.status, 0, done.message);
  assert.equal(json(record(root)).headSha, head);
});

test('B2：外部 run --register 复审期间 CI 未完成，绿灯后登记', () => {
  const { root, head, dir, env } = externalFixture();
  const out = path.join(dir, 'run');
  const run = ciCli(root, 'external-review', [...runArgs, '--wait-ci=2', '--out-dir', out],
    [ciView(head, [pendingCheck]), ciView(head)], { env: { ...env, EK_TEST_REPORT_READY: path.join(out, 'result', 'review.json') } });
  assert.equal(run.status, 0, run.message);
  assert.ok(run.calls.filter((c) => c.args[1] === 'view' && c.published && !c.locks.length).length >= 2);
  assert.equal(json(record(root)).headSha, head);
  assert.ok(fs.existsSync(path.join(out, 'result', 'review.json')));
});

test('B2：pre-push 外部复审拒绝 wait-ci', () => {
  const root = featureRepo();
  const cli = ciCli(root, 'external-review', ['run', '--executor', 'fake', '--register', '--wait-ci'], []);
  assert.notEqual(cli.status, 0);
  assert.match(cli.message, /wait-ci/);
  assert.match(cli.message, /pre-push|--pr/);
});

for (const command of ['run --register', 'register']) {
  test('B2：外部 ' + command + ' 不带 wait-ci 遇进行中立即拒绝', () => {
    const { root, head, dir, env } = externalFixture();
    const out = path.join(dir, 'run');
    let args = [...runArgs, '--out-dir', out];
    if (command === 'register') {
      const saved = ciCli(root, 'external-review', ['run', '--executor', 'fake', '--pr', '7', '--out-dir', out], [ciView(head)], { env });
      assert.equal(saved.status, 0, saved.message);
      args = ['register', '--run-dir', out, '--pr', '7', '--summary', '已核对'];
    }
    const waiting = ciView(head, [pendingCheck]);
    const cli = ciCli(root, 'external-review', args, [waiting], { env });
    assert.notEqual(cli.status, 0);
    assert.match(cli.message, /unit/);
    assert.ok(fs.existsSync(path.join(out, 'result', 'review.json')));
    assert.equal(fs.existsSync(record(root)), false);
    assert.equal(cli.calls.filter((c) => c.args[1] === 'view' && c.locks.includes('pr-7')).length, 1);
  });
}

test('外部 run --register --wait-ci 报告保存后配置不可读时退出非零、不登记并提示补登命令', () => {
  const { root, head, dir, env } = externalFixture();
  const out = path.join(dir, 'run');
  const resultDir = path.join(out, 'result');
  const report = path.join(resultDir, 'review.json');
  const cli = ciCli(root, 'external-review', [...runArgs, '--wait-ci', '--out-dir', out],
    [ciView(head, [pendingCheck])], { env: { ...env, EK_TEST_BREAK_CONFIG_ON: resultDir } });
  assert.equal(cli.status, 1, cli.message);
  assert.ok(fs.existsSync(report), '报告应已保留在运行目录');
  assert.equal(fs.existsSync(record(root)), false, '配置不可读时不应写登记记录');
  assert.match(cli.message, /等待 CI 前读取配置失败/);
  assert.ok(cli.message.includes('register --run-dir "' + out + '"'), cli.message);
});
