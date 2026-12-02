// B2 的 CI 分类、虚拟时间边界和提交绑定。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as lib from '../gate/lib.mjs';
import { ciView, ciGh, ciClock, ciPrRepo, greenCheck, pendingCheck } from './helpers.mjs';

const { root, head: A } = ciPrRepo();
const B = 'b'.repeat(40);
const ctx = (name, state) => ({ __typename: 'StatusContext', context: name, state });

async function wait(views, options = {}) {
  const clock = ciClock();
  const lines = [];
  let reads = 0;
  const gh = ciGh(() => views[Math.min(reads++, views.length - 1)]);
  const result = await lib.waitForCi({ root, pr: '7', requiredChecks: ['unit'],
    minutes: 4, gh, ...clock, log: (s) => lines.push(s), ...options });
  return { result, clock, reads, lines, gh };
}

test('B2：等待分钟数与默认轮询、空列表宽限', () => {
  assert.equal(lib.parseWaitCi(undefined), null);
  assert.equal(lib.parseWaitCi(true), 90);
  assert.equal(lib.parseWaitCi('0.5'), 0.5);
  for (const bad of ['', '0', '-1', 'abc', '2x', 'Infinity', 'NaN']) {
    assert.throws(() => lib.parseWaitCi(bad), undefined, bad);
  }
  assert.deepEqual([lib.CI_WAIT_DEFAULT_MINUTES, lib.CI_POLL_MS, lib.CI_EMPTY_GRACE_MS], [90, 20000, 180000]);
});

test('B2：ciStatus 区分进行中、失败和软跳过，并保留原有问题', () => {
  const checks = [pendingCheck, ctx('lint', 'EXPECTED'), ctx('build', 'PENDING'), ctx('ship', 'ERROR'),
    { ...greenCheck, name: 'e2e', conclusion: 'NEUTRAL' }];
  const ci = lib.ciStatus(checks, ['unit']);
  assert.deepEqual(ci.pending.map((x) => x.name).sort(), ['build', 'lint', 'unit']);
  assert.deepEqual(ci.failed.map((x) => x.name), ['ship']);
  for (const item of [...ci.pending, ...ci.failed]) {
    assert.equal(typeof item.label, 'string');
    assert.ok(item.shown, item.name);
    assert.ok(ci.problems.some((line) => line.includes(item.name)), item.name);
  }
  assert.deepEqual(lib.ciStatus([], []).pending, []);
  assert.deepEqual(lib.ciStatus([], []).failed, []);
});

test('B2：进行中每二十秒查一次，全部成功返回最后的 PR', async () => {
  const { result, clock, reads, lines } = await wait([ciView(A, [pendingCheck]), ciView(A)]);
  assert.equal(result.ok, true);
  assert.equal(result.head, A);
  assert.equal(result.st.head, A);
  assert.deepEqual(clock.sleeps, [20000]);
  assert.equal(reads, 2);
  assert.match(lines.join('\n'), /unit/);
});

for (const conclusion of ['FAILURE', 'CANCELLED', 'TIMED_OUT']) {
  test('B2：等待中遇到 ' + conclusion + ' 立即列出失败项', async () => {
    const { result, reads, clock } = await wait([ciView(A, [pendingCheck]),
      ciView(A, [pendingCheck, { ...greenCheck, name: 'integration', conclusion }]), ciView(A)]);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'failed');
    assert.match(result.lines.join('\n'), /integration/);
    assert.equal(reads, 2);
    assert.deepEqual(clock.sleeps, [20000]);
  });
}

test('B2：到一分钟上限列出仍在运行的检查', async () => {
  const { result, clock } = await wait([ciView(A, [pendingCheck])], { minutes: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'timeout');
  assert.match(result.lines.join('\n'), /unit/);
  assert.equal(clock.now(), 60000);
});

test('B2：半分钟上限位于两次轮询之间，等待不能越过上限', async () => {
  const { result, clock } = await wait([ciView(A, [pendingCheck])], { minutes: 0.5 });
  assert.equal(result.reason, 'timeout');
  assert.equal(clock.now(), 30000);
});

for (const [label, views, options] of [
  ['等待中新推送', [ciView(A, [pendingCheck]), ciView(B)], {}],
  ['首次读取已不是被审提交', [ciView(B)], { expectHead: A }],
]) {
  test('B2：' + label + '，列出原提交与新提交', async () => {
    const { result } = await wait(views, options);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'head-changed');
    for (const sha of [A, B]) assert.ok(result.lines.join('\n').includes(sha.slice(0, 12)));
  });
}

for (const state of ['CLOSED', 'MERGED']) {
  test('B2：PR 为 ' + state + ' 时停止', async () => {
    const { result, clock } = await wait([ciView(A, [pendingCheck], { state })]);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'closed');
    assert.ok(result.lines.join('').trim());
    assert.deepEqual(clock.sleeps, []);
  });
}

for (const [label, checks] of [
  ['缺失', [ctx('other', 'SUCCESS')]],
  ['跳过', [{ ...greenCheck, conclusion: 'SKIPPED' }]],
]) {
  test('B2：必需检查' + label + '且无进行中项时 blocked', async () => {
    const { result, clock } = await wait([ciView(A, checks)]);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'blocked');
    assert.match(result.lines.join('\n'), /unit/);
    assert.equal(clock.now(), label === '缺失' ? lib.CI_EMPTY_GRACE_MS : 0);
  });
}

test('M2：部分必需检查成功，宽限内补报即可通过', async () => {
  const { result, clock } = await wait([ciView(A), ciView(A, [greenCheck, ctx('integration', 'SUCCESS')])],
    { requiredChecks: ['unit', 'integration'] });
  assert.equal(result.ok, true);
  assert.deepEqual(clock.sleeps, [20000]);
});

test('M2：部分必需检查成功，宽限后仍缺才 blocked', async () => {
  const { result, clock } = await wait([ciView(A)], { requiredChecks: ['unit', 'integration'], emptyGraceMs: 25000 });
  assert.equal(result.reason, 'blocked');
  assert.match(result.lines.join(' '), /integration/);
  assert.deepEqual(clock.sleeps, [20000, 5000]);
});

test('M2：缺报同时已有必需检查跳过，直接停止', async () => {
  const { result, clock } = await wait([ciView(A, [{ ...greenCheck, conclusion: 'SKIPPED' }])],
    { requiredChecks: ['unit', 'integration'] });
  assert.equal(result.reason, 'blocked');
  assert.deepEqual(clock.sleeps, []);
});

test('B2：空检查列表在三分钟宽限内出现检查即可继续', async () => {
  const { result, clock } = await wait([...Array(8).fill(ciView(A, [])), ciView(A)]);
  assert.equal(result.ok, true);
  assert.equal(clock.now(), 160000);
});

test('B2：空列表恰到三分钟报没有任何 CI 检查', async () => {
  const { result, clock } = await wait([ciView(A, [])]);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'blocked');
  assert.match(result.lines.join('\n'), /PR 上没有任何 CI 检查/);
  assert.equal(clock.now(), 180000);
});

test('B7：readPr 请求 isDraft，等待草稿时给 ready 命令', async () => {
  const { result, gh, clock } = await wait([ciView(A, [], { isDraft: true })]);
  assert.ok(gh.calls[0][gh.calls[0].indexOf('--json') + 1].split(',').includes('isDraft'));
  assert.equal(result.reason, 'draft');
  assert.equal(result.ok, false);
  assert.match(result.lines.join('\n'), /gh pr ready 7/);
  assert.deepEqual(clock.sleeps, []);
});

test('B7：旧 gh 响应缺少 isDraft 时按非草稿处理', async () => {
  const { result } = await wait([ciView(A, [greenCheck], { isDraft: undefined })]);
  assert.equal(result.ok, true);
  assert.equal(result.st.draft, false);
});

test('C-M5：绿灯查询恰到上限可通过，超出一毫秒则超时', () => {
  for (const duration of [60000, 60001]) {
    const clock = ciClock();
    const gh = ciGh(() => {
      clock.sleep(duration);
      return ciView(A);
    });
    const result = lib.waitForCi({ root, pr: '7', gh, minutes: 1, ...clock, log() {} });
    assert.equal(result.ok, duration === 60000);
    if (!result.ok) {
      assert.equal(result.reason, 'timeout');
      assert.match(result.lines.join(' '), /最后一次查询在上限之后才返回/);
    }
  }
});

test('C-M2：读取 PR 目标分支，旧响应缺字段时返回 null', () => {
  for (const baseRefName of ['release/v1', undefined]) {
    const gh = ciGh(ciView(A, [greenCheck], { baseRefName }));
    const st = lib.readPr(root, '7', gh);
    assert.ok(gh.calls[0].at(-1).split(',').includes('baseRefName'));
    assert.equal(st.baseRef, baseRefName ?? null);
  }
});

test('R2 C-M1：读取 PR 的 url，旧响应返回 null', () => {
  for (const url of ['https://github.com/team/project/pull/7', undefined]) {
    const gh = ciGh(ciView(A, [greenCheck], { url }));
    assert.equal(lib.readPr(root, '7', gh).url, url ?? null);
    assert.ok(gh.calls[0].at(-1).split(',').includes('url'));
  }
});

test('R3 C-M2：查询收到剩余预算，最后 500 毫秒不抬高，耗尽后不再查询', () => {
  const clock = ciClock();
  const budgets = [];
  const gh = (args, cwd, opts) => {
    budgets.push(opts?.timeoutMs);
    return ciGh(ciView(A, [pendingCheck]))(args);
  };
  const result = lib.waitForCi({ root, pr: '7', minutes: 0.675, gh, ...clock, log() {} });
  assert.equal(result.reason, 'timeout');
  assert.deepEqual(budgets, [40500, 20500, 500]);
  assert.match(result.lines.join(' '), /unit/);
});

test('R3 K-M1：系统时间跳变不影响默认 CI 等待预算', (t) => {
  let wall = 0;
  t.mock.method(Date, 'now', () => wall);
  const gh = ciGh(() => {
    wall += 60001;
    return ciView(A);
  });
  const result = lib.waitForCi({ root, pr: '7', gh, minutes: 1, log() {} });
  assert.equal(result.ok, true, result.lines.join(' '));
});

test('R2 C-M2：CI 查询超时返回 timeout，其他查询错误照常抛出', () => {
  const query = (gh) => lib.waitForCi({ root, pr: '7', gh, ...ciClock(), log() {} });
  const slow = () => ({ error: Object.assign(new Error('超时'), { code: 'ETIMEDOUT' }) });
  assert.throws(() => lib.readPr(root, '7', slow), { code: 'EK_GH_TIMEOUT' });
  for (const gh of [slow, () => { throw Object.assign(new Error('超时'), { code: 'EK_GH_TIMEOUT' }); }]) {
    const result = query(gh);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'timeout');
    assert.match(result.lines.join(' '), /CI 查询在剩余预算内没有返回/);
  }
  assert.throws(() => query(() => ({ status: 1, stderr: '查询失败' })), /查询失败/);
});
