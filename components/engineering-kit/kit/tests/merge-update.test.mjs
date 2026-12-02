// B2/B6：只有临时的本地 bare 远端，没有 GitHub 网络调用。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import * as gate from '../gate/merge.mjs';
import { git as runGit, withLock } from '../gate/lib.mjs';
import { recordReview } from '../gate/review.mjs';
import { ciCli, ciClock, ciGh, ciPrRepo, ciReviewOptions, ciView, commitAll, git,
  greenCheck, heldLocks, pendingCheck, tmpDir, write } from './helpers.mjs';

const success = { status: 0, stdout: '', stderr: '' };
const revision = (root, ref) => git(root, ['rev-parse', ref]).trim();
const merged = (cli) => cli.calls.filter((c) => c.args[1] === 'merge');

async function reviews(root, head) {
  for (const kind of ['code', 'consistency']) {
    const r = await recordReview(ciReviewOptions(root, head, kind));
    assert.equal(r.ok, true, r.message);
  }
}

test('B6：解析接受更新与显式分钟数，拒绝未知旗标', () => {
  for (const [flags, update, waitMinutes] of [[[], false, null], [['--update'], true, 90],
    [['--wait-ci'], false, 90], [['--wait-ci=0.5', '--update'], true, 0.5]]) {
    assert.deepEqual(gate.parseMergeArgs(['7', ...flags]), { pr: '7', method: 'squash', waitMinutes, update });
  }
  assert.equal(gate.parseMergeArgs(['7', '--method', 'rebase']).method, 'rebase');
  for (const invalid of [[], ['--update'], ['7', '--unknown'], ['7', '--wait-ci=-1'], ['7', '--wait-ci=abc']]) {
    assert.throws(() => gate.parseMergeArgs(invalid));
  }
});

test('B6：无 update 时成功合并且从未取得队列锁或更新分支', async () => {
  const { root, head } = ciPrRepo();
  await reviews(root, head);
  const cli = ciCli(root, 'merge', ['7'], [ciView(head)]);
  assert.equal(cli.status, 0, cli.message);
  assert.equal(merged(cli).length, 1);
  assert.ok(merged(cli)[0].args.includes(head));
  assert.ok(cli.calls.every((c) => !c.locks.includes('merge-queue') && c.args[1] !== 'update-branch'));
});

test('H2：普通合并拒绝错误或缺失的实时目标，等待后复查改向', async () => {
  const { root, head } = ciPrRepo();
  await reviews(root, head);
  for (const [flags, baseRefName] of [[[], 'release'], [[], undefined], [['--wait-ci'], 'release']]) {
    const lockedView = ciView(head, [greenCheck], { baseRefName });
    const cli = ciCli(root, 'merge', ['7', ...flags], [ciView(head)], { lockedView });
    assert.equal(cli.status, 1, cli.message);
    assert.match(cli.message, /目标分支.*main/);
    assert.equal(merged(cli).length, 0);
  }
});

test('M8：合并后重读远端，退出码区分已合并、已受理与无法确认', async () => {
  const { root, head } = ciPrRepo();
  await reviews(root, head);
  for (const [response, code, message] of [
    [JSON.stringify({ state: 'OPEN', headRefOid: head, baseRefName: 'main' }), 2, /已受理、待合并/], [JSON.stringify({ state: 'MERGED', headRefOid: head, baseRefName: 'main' }), 0, /已合并 PR/],
    ['{"state":"CLOSED"}', 1, /CLOSED/], ['{}', 1, /状态/], ['invalid', 1, /状态/],
  ]) {
    const cli = ciCli(root, 'merge', ['7'], [ciView(head)], { env: { EK_TEST_MERGE_CONFIRM: response } });
    assert.equal(cli.status, code, cli.message);
    assert.match(cli.message, message);
    if (code !== 0) assert.doesNotMatch(cli.message, /已合并 PR|远端分支已删除/);
    assert.deepEqual(cli.calls.slice(-2).map(c => c.args[1]), ['merge', 'view']);
  }
});

test('二轮 M2：仅身份匹配的 OPEN 回包可报告待合并', async () => {
  const { root, head } = ciPrRepo();
  await reviews(root, head);
  for (const [identity, code] of [
    [{ headRefOid: head, baseRefName: 'main' }, 2],
    [{ headRefOid: 'b'.repeat(40), baseRefName: 'main' }, 1],
    [{ headRefOid: head, baseRefName: 'release' }, 1], [{ baseRefName: 'main' }, 1], [{ headRefOid: head }, 1],
  ]) {
    const response = JSON.stringify({ state: 'OPEN', ...identity });
    const cli = ciCli(root, 'merge', ['7'], [ciView(head)], { env: { EK_TEST_MERGE_CONFIRM: response } });
    assert.equal(cli.status, code, cli.message);
    assert.match(cli.message, code === 2 ? /已受理、待合并/ : /合并请求已提交，但 PR 的头提交或目标分支缺失或不符，请重新核对/);
    if (code === 1) assert.doesNotMatch(cli.message, /已受理、待合并/);
  }
});

test('首轮 M2：MERGED 但头或目标不符时 CLI 拒绝为已核对的提交背书', async () => {
  const { root, head } = ciPrRepo();
  await reviews(root, head);
  for (const identity of [{ headRefOid: 'b'.repeat(40), baseRefName: 'main' }, { headRefOid: head, baseRefName: 'release' }, {}]) {
    const response = JSON.stringify({ state: 'MERGED', ...identity });
    const cli = ciCli(root, 'merge', ['7'], [ciView(head)], { env: { EK_TEST_MERGE_CONFIRM: response } });
    assert.equal(cli.status, 1, cli.message);
    assert.match(cli.message, /PR 已合并，但无法确认是本次核对的版本/);
    assert.ok(!cli.message.includes(head.slice(0, 12)), cli.message);
  }
});

test('首轮 M3：命令出错后核对远端身份，仅已确认合并时提示手动清理', async () => {
  const { root, head } = ciPrRepo();
  await reviews(root, head);
  const matches = { state: 'MERGED', headRefOid: head, baseRefName: 'main' };
  for (const response of [matches, { ...matches, state: 'OPEN' }, { ...matches, baseRefName: 'other' }, null]) {
    const calls = [];
    const gh = args => {
      calls.push(args);
      if (args[1] === 'merge') return { status: 1, stderr: '本地清理失败\n第二行详情' };
      if (calls.length === 1) return { status: 0, stdout: JSON.stringify(ciView(head)) };
      return response ? { status: 0, stdout: JSON.stringify(response) } : { status: 1, stderr: '状态查询失败' };
    };
    const merge = () => gate.mergePr({ root, pr: '7', gh });
    if (response === matches) {
      const result = merge();
      assert.equal(result.ok, true);
      assert.match(result.notes.join(' '), /合并已发生.*命令返回错误.*本地清理失败.*手动清理分支/);
      assert.doesNotMatch(result.notes.join(' '), /第二行详情/);
    } else if (response?.state === 'MERGED') {
      const result = merge();
      assert.equal(result.ok, false);
      assert.match(result.problems.join(' '), /PR 已合并，但无法确认是本次核对的版本/);
    } else {
      assert.throws(merge, /gh pr merge 失败：本地清理失败/);
    }
    assert.deepEqual(calls.map(args => args[1]), ['view', 'merge', 'view']);
    assert.deepEqual(calls.at(-1).at(-1).split(',').sort(), ['baseRefName', 'headRefOid', 'state']);
  }
});

test('B2：合并只带 wait-ci 时锁外等绿、进 PR 锁复查后合并', async () => {
  const { root, head } = ciPrRepo();
  await reviews(root, head);
  const cli = ciCli(root, 'merge', ['7', '--wait-ci'], [ciView(head, [pendingCheck]), ciView(head)]);
  assert.equal(cli.status, 0, cli.message);
  assert.ok(cli.calls.filter((c) => c.args[1] === 'view' && !c.locks.length).length >= 2);
  assert.ok(cli.calls.some((c) => c.args[1] === 'view' && c.locks.includes('pr-7')));
  assert.ok(cli.calls.every((c) => !c.locks.includes('merge-queue')));
  assert.equal(merged(cli).length, 1);
});

test('B2：锁外绿灯后锁内转红仍拒绝合并', async () => {
  const { root, head } = ciPrRepo();
  await reviews(root, head);
  const cli = ciCli(root, 'merge', ['7', '--wait-ci=2'], [ciView(head)],
    { lockedView: ciView(head, [{ ...greenCheck, conclusion: 'FAILURE' }]) });
  assert.equal(cli.status, 1, cli.message);
  assert.match(cli.message, /unit/);
  assert.ok(cli.calls.some((c) => c.args[1] === 'view' && !c.locks.length), '先在锁外读到绿灯');
  assert.ok(cli.calls.some((c) => c.args[1] === 'view' && c.locks.includes('pr-7')), '锁内复查读到红灯');
  assert.equal(merged(cli).length, 0);
});

test('B2：合并不带 wait-ci 时遇进行中立即拒绝', () => {
  const { root, head } = ciPrRepo();
  const cli = ciCli(root, 'merge', ['7'], [ciView(head, [pendingCheck]), ciView(head)]);
  assert.equal(cli.status, 1, cli.message);
  assert.match(cli.message, /unit/);
  assert.equal(cli.calls.filter((c) => c.args[1] === 'view').length, 1);
  assert.equal(merged(cli).length, 0);
});

test('B7：合并草稿提示 gh pr ready，省略空 CI 的重复报错', () => {
  const { root, head } = ciPrRepo();
  const cli = ciCli(root, 'merge', ['7'], [ciView(head, [], { isDraft: true })]);
  assert.equal(cli.status, 1);
  assert.match(cli.message, /草稿.*gh pr ready 7/);
  assert.doesNotMatch(cli.message, /没有任何 CI 检查/);
  assert.equal(merged(cli).length, 0);
});

/** 预先建好主干和 PR 可能前进的真实提交，单独移动 bare 仓库引用模拟服务器。 */
async function remoteRepo(rounds, conflict, retireCheck = false) {
  const { root, head } = ciPrRepo({ base: 'origin/main', ...(retireCheck && { requiredChecks: ['unit'] }) });
  const remote = tmpDir('ekit-bare-');
  git(remote, ['init', '--bare', '-q', '-b', 'main']);
  git(root, ['remote', 'add', 'origin', remote]);
  git(root, ['push', 'origin', 'main', 'feat:refs/pull/7/head']);
  await reviews(root, head);
  const bases = [revision(root, 'main')];
  const heads = [head];
  git(root, ['branch', 'future-base', 'main']);
  git(root, ['branch', 'future-pr', 'feat']);
  for (let n = 1; n <= rounds; n++) {
    git(root, ['switch', 'future-base']);
    if (retireCheck && n === 1) {
      const config = JSON.parse(fs.readFileSync(path.join(root, 'engineering.config.json'), 'utf8'));
      config.requiredChecks = ['new-unit'];
      write(root, 'engineering.config.json', JSON.stringify(config, null, 2));
    }
    write(root, conflict ? 'src/dedup.ts' : 'upstream-' + n, '主干版本 ' + n);
    commitAll(root, '主干前进 ' + n);
    bases.push(revision(root, 'HEAD'));
    git(root, ['switch', 'future-pr']);
    if (conflict) {
      write(root, 'src/dedup.ts', '与主干冲突的 PR 版本');
      commitAll(root, '更新后仍有冲突');
    } else {
      git(root, ['merge', '--no-ff', '--no-edit', 'future-base']);
    }
    heads.push(revision(root, 'HEAD'));
  }
  git(root, ['switch', 'feat']);
  git(root, ['push', 'origin', 'future-pr:refs/fixtures/future-pr', 'future-base:refs/fixtures/future-base']);
  return { root, head, remote, bases, heads };
}

test('B6：真实 CLI 只带 update 也会在队列锁内等 CI 再合并', async () => {
  const { root, head } = await remoteRepo(0);
  const cli = ciCli(root, 'merge', ['7', '--update'], [ciView(head, [pendingCheck]), ciView(head)]);
  assert.equal(cli.status, 0, cli.message);
  assert.ok(cli.calls.filter((c) => c.args[1] === 'view' && c.locks.includes('merge-queue') && !c.locks.includes('pr-7')).length >= 2);
  const calls = merged(cli);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes(head));
  assert.deepEqual(calls[0].locks.sort(), ['merge-queue', 'pr-7']);
  assert.deepEqual(heldLocks(root), []);
});

// 只注入远端地址的读取，所有 fetch 始终访问同一个临时 bare 仓库。
const localFetch = (remoteUrl) => (cwd, args) => args.join(' ') === 'remote get-url origin'
  ? { ok: true, out: remoteUrl } : runGit(cwd, args);

async function exercise({ rounds = 1, startsBehind = true, advanceDuringCi = false, updateError = false, unchanged = false, conflict = false, ciFailure, retireCheck = false, remoteUrl, prUrl } = {}) {
  assert.equal(typeof gate.mergeWithUpdate, 'function', '规格 1.7 应导出 mergeWithUpdate');
  const { root, remote, bases, heads } = await remoteRepo(rounds, conflict, retireCheck);
  let baseNumber = startsBehind ? 1 : 0;
  let headNumber = 0;
  const moveBase = () => git(remote, ['update-ref', 'refs/heads/main', bases[baseNumber]]);
  moveBase();
  const finishedCi = new Set();
  const pendingHeads = [];
  const locksDuringSleep = [];
  const updates = [];
  const merges = [];
  const clock = ciClock();
  const gh = ciGh(() => {
    const locks = heldLocks(root);
    let checks = [greenCheck];
    if (!locks.includes('pr-7') && !finishedCi.has(headNumber) && headNumber === baseNumber) {
      if (pendingHeads.at(-1)?.head !== heads[headNumber]) pendingHeads.push({ head: heads[headNumber], locks });
      checks = [pendingCheck];
    }
    let reportedHead = heads[headNumber];
    if (finishedCi.has(headNumber)) {
      if (ciFailure === 'failed') checks = [{ ...greenCheck, conclusion: 'FAILURE' }];
      if (ciFailure === 'timeout') checks = [pendingCheck];
      if (ciFailure === 'head-changed') reportedHead = 'd'.repeat(40);
    }
    if (retireCheck && headNumber > 0) checks = checks.map((check) => ({ ...check, name: 'new-unit' }));
    return ciView(reportedHead, checks, { url: prUrl, mergeable: conflict && headNumber ? 'CONFLICTING' : 'MERGEABLE',
      mergeStateStatus: conflict && headNumber ? 'DIRTY' : 'CLEAN' });
  }, {
    api: (args) => {
      updates.push({ args, locks: heldLocks(root) });
      if (updateError) return { status: 1, stdout: '', stderr: 'fixture: merge conflict' };
      if (unchanged) return success;
      assert.ok(baseNumber > headNumber, '远端本来就包含当前主干');
      headNumber = baseNumber;
      git(remote, ['update-ref', 'refs/pull/7/head', heads[headNumber]]);
      return success;
    },
    merge: (args) => { merges.push({ args, locks: heldLocks(root) }); return success; },
  });
  let result;
  const trace = path.join(tmpDir('ekit-fetch-trace-'), 'git.jsonl');
  const oldTrace = process.env.GIT_TRACE2_EVENT;
  try {
    process.env.GIT_TRACE2_EVENT = trace;
    result = await gate.mergeWithUpdate({ root, pr: '7', method: 'squash', minutes: 2, gh, now: clock.now,
      git: remoteUrl ? localFetch(remoteUrl) : runGit,
      sleep(ms) {
        clock.sleep(ms);
        locksDuringSleep.push(heldLocks(root));
        if (pendingHeads.at(-1)?.head !== heads[headNumber] || finishedCi.has(headNumber)) return;
        finishedCi.add(headNumber);
        if (advanceDuringCi && baseNumber === headNumber && baseNumber < rounds) {
          baseNumber++;
          moveBase();
        }
      } });
  } finally {
    if (oldTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = oldTrace;
  }
  assert.deepEqual(heldLocks(root), [], '合并入口结束后释放锁');
  const fetches = fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').trim().split('\n')
    .map((line) => JSON.parse(line)).filter((e) => e.event === 'start' && e.argv.includes('fetch')).map((e) => e.argv) : [];
  return { calls: gh.calls, updates, merges, pendingHeads, heads, result, clock, fetches, locksDuringSleep };
}

test('B6：落后时更新、等待并沿用旧记录，合并命令绑定新提交', async () => {
  const r = await exercise();
  assert.equal(r.result.ok, true, r.result.problems.join('\n'));
  assert.equal(r.result.head, r.heads[1]);
  const notes = r.result.notes.join('\n');
  assert.match(notes, /更新/);
  assert.match(notes, /沿用/);
  assert.match(notes, /仓库身份未核验/);
  assert.ok(r.calls.every((args) => !args.includes('--repo') && !args.includes('--hostname')));
  assert.ok(notes.includes(r.heads[1].slice(0, 12)), notes);
  assert.equal(r.updates.length, 1, JSON.stringify(r.result));
  assert.deepEqual(r.updates[0].args, ['api', '--method', 'PUT', 'repos/{owner}/{repo}/pulls/7/update-branch', '-f', 'expected_head_sha=' + r.heads[0]]);
  assert.deepEqual(r.updates[0].locks, ['merge-queue']);
  assert.deepEqual(r.pendingHeads, [{ head: r.heads[1], locks: ['merge-queue'] }]);
  assert.ok(r.locksDuringSleep.length > 0, '实际经过 CI 等待');
  for (const locks of r.locksDuringSleep) assert.deepEqual(locks, ['merge-queue']);
  assert.equal(r.merges.length, 1, JSON.stringify(r.result));
  assert.ok(r.fetches.length >= 3, '初始抓取、更新后抓取、CI 后再抓取');
  assert.ok(r.fetches.some((args) => args.includes('origin') && args.some((a) => a.includes('refs/pull/7/head'))));
  assert.deepEqual(r.merges[0].locks, ['merge-queue', 'pr-7']);
  const args = r.merges[0].args;
  assert.equal(args[args.indexOf('--match-head-commit') + 1], r.heads[1]);
});

test('B6：已包含主干时直接等 CI 并在记录中说明无需更新', async () => {
  const r = await exercise({ rounds: 0, startsBehind: false });
  assert.equal(r.result.ok, true, r.result.problems.join('\n'));
  assert.equal(r.updates.length, 0);
  assert.equal(r.merges.length, 1);
  assert.match(r.result.notes.join('\n'), /无需更新|未更新|不用更新|不需更新|已.*最新|未落后|已包含/);
});

test('B6：CI 期间主干前进一次后重新更新再合并', async () => {
  const r = await exercise({ startsBehind: false, advanceDuringCi: true });
  assert.equal(r.updates.length, 1, JSON.stringify(r.result));
  assert.equal(r.merges.length, 1);
  assert.ok(r.merges[0].args.includes(r.heads[1]));
  assert.deepEqual(r.pendingHeads.map((p) => p.head), r.heads);
});

test('B6：第三轮 CI 后仍落后时停止，不能进行第四轮', async () => {
  const r = await exercise({ rounds: 3, startsBehind: false, advanceDuringCi: true });
  assert.equal(r.result.ok, false);
  assert.deepEqual(r.pendingHeads.map((p) => p.head), r.heads.slice(0, 3), JSON.stringify(r.result));
  assert.equal(r.updates.length, 2);
  assert.equal(r.merges.length, 0);
  assert.match(r.result.problems.join('\n'), /落后|主干.*前进|跟不上/);
});

for (const [label, options] of [['update-branch 失败', { updateError: true }], ['更新后仍冲突', { conflict: true }]]) {
  test('B6：' + label + '时不合并并释放锁', async () => {
    const r = await exercise(options);
    assert.equal(r.result.ok, false);
    assert.equal(r.updates.length, 1, JSON.stringify(r.result));
    assert.equal(r.merges.length, 0);
    assert.match(r.result.problems.join('\n'), /冲突|conflict|update-branch/i);
  });
}

test('B6：更新请求成功但 PR 头六十秒未变时停止', async () => {
  const r = await exercise({ unchanged: true });
  assert.equal(r.result.ok, false);
  assert.equal(r.updates.length, 1);
  assert.equal(r.merges.length, 0);
  assert.equal(r.clock.now(), 60000);
  assert.match(r.result.problems.join('\n'), /提交|分支|超时/);
});

for (const [failure, label] of [['failed', '失败'], ['timeout', '超时'], ['head-changed', '最终提交变化']]) {
  test('B6：更新流程中的 CI ' + label + '返回失败并释放队列锁', async () => {
    const r = await exercise({ rounds: 0, startsBehind: false, ciFailure: failure });
    assert.equal(r.result.ok, false);
    assert.equal(r.merges.length, 0);
    const message = r.result.problems.join('\n');
    if (failure === 'head-changed') {
      for (const sha of [r.heads[0], 'd'.repeat(40)]) assert.ok(message.includes(sha.slice(0, 12)), message);
    } else {
      assert.match(message, /unit/);
    }
  });
}

test('B6：fetch 本地不存在的远端失败，退出 1 并释放锁', async () => {
  const { root, head } = ciPrRepo();
  git(root, ['remote', 'add', 'origin', path.join(tmpDir(), 'absent.git')]);
  const cli = ciCli(root, 'merge', ['7', '--update'], [ciView(head)]);
  assert.equal(cli.status, 1, cli.message);
  assert.match(cli.message, /fetch|抓取/);
  assert.equal(merged(cli).length, 0);
  assert.deepEqual(heldLocks(root), []);
  const result = await gate.mergeWithUpdate({ root, pr: '7', method: 'squash', minutes: 1, gh: ciGh(ciView(head)), ...ciClock() });
  assert.equal(result.ok, false);
  assert.match(result.problems.join('\n'), /fetch|抓取/);
  assert.deepEqual(heldLocks(root), []);
});

test('B6：另一 PR 持有队列锁时排队到短上限，退出 1 且不动持有者的锁', () => {
  const { root, head } = ciPrRepo();
  withLock(root, 'merge-queue', () => {
    const cli = ciCli(root, 'merge', ['7', '--update', '--wait-ci=0.003'], [ciView(head)]);
    assert.equal(cli.status, 1);
    assert.match(cli.message, /合并队列锁|merge-queue/);
    assert.equal(merged(cli).length, 0);
    assert.deepEqual(heldLocks(root), ['merge-queue']);
  }, 'PR 合并队列锁');
  assert.deepEqual(heldLocks(root), []);
});

test('C-M2：队列入口与更新前均拒绝指向发布分支的 PR', async () => {
  const { root, remote, bases, head } = await remoteRepo(1);
  for (const retargeted of [false, true]) {
    if (retargeted) git(remote, ['update-ref', 'refs/heads/main', bases[1]]);
    let reads = 0;
    const gh = ciGh(() => ciView(head, [greenCheck], { baseRefName: retargeted && reads++ === 0 ? 'main' : 'release/v1' }));
    const result = gate.mergeWithUpdate({ root, pr: '7', gh });
    assert.equal(result.ok, false);
    assert.match(result.problems.join(' '), /目标分支.*release\/v1.*基准分支.*main.*不一致/);
    assert.ok(gh.calls.every((args) => args[0] === 'pr' && args[1] === 'view'));
  }
});

test('C-M3：第二轮等待和合并均采用刚抓取的主干检查名', async () => {
  const r = await exercise({ startsBehind: false, advanceDuringCi: true, retireCheck: true });
  assert.equal(r.result.ok, true, r.result.problems.join(' '));
  assert.deepEqual(r.pendingHeads.map((p) => p.head), r.heads);
  assert.deepEqual(r.result.ci.passed.map((p) => p.name), ['new-unit']);
});

test('C-M4：读取后出现新推送，更新请求保留远端的新头', async () => {
  const { root, remote, bases, heads } = await remoteRepo(1);
  git(remote, ['update-ref', 'refs/heads/main', bases[1]]);
  let requests = 0;
  const gh = ciGh(ciView(heads[0]), { api(args) {
    requests++;
    git(remote, ['update-ref', 'refs/pull/7/head', heads[1], heads[0]]);
    assert.ok(args.includes('expected_head_sha=' + heads[0]));
    return { status: 1, stderr: 'gh: Expected head sha did not match current head ref. (HTTP 422)' };
  } });
  const result = gate.mergeWithUpdate({ root, pr: '7', gh });
  assert.equal(result.ok, false);
  assert.match(result.problems.join(' '), /PR 在读取与更新之间有新推送，停止/);
  assert.equal(requests, 1);
  assert.equal(revision(remote, 'refs/pull/7/head'), heads[1]);
  assert.ok(gh.calls.every((args) => args[1] !== 'merge'));
});

test('R2 C-M1：队列入口和更新前核对仓库，兼容本地远端和旧 PR 响应', async () => {
  const { root, remote, bases, head } = await remoteRepo(1);
  const url = 'https://github.com/Team/Project/pull/7';
  const other = 'https://github.com/another/project/pull/7';
  for (const [remoteUrl, prUrl, ok] of [
    ['https://github.com/team/project.git', url, true],
    ['ssh://git@ssh.github.com:443/team/project.git', url, true],
    ['ssh://git@ssh.github.com:443/team/project.git', other, false],
    ['ssh://git@GITHUB.COM/TEAM/Project.git', other, false],
    ['git@github.com:team/PROJECT.git', other, false],
    ['https://user:SECRET@github.com/team/project.git', 'https://user:SECRET@github.com/another/project/pull/7', false],
    [remote, url, true],
    ['git@github.com:team/project.git', undefined, true],
    [remote, undefined, true],
  ]) {
    const gh = ciGh(ciView(head, [greenCheck], { url: prUrl }), { merge: () => success });
    const result = gate.mergeWithUpdate({ root, pr: '7', gh, git: localFetch(remoteUrl) });
    assert.equal(result.ok, ok, result.problems.join(' '));
    assert.doesNotMatch([...result.notes, ...result.problems].join('\n'), /SECRET/);
    assert.equal(gh.calls.some((args) => args[1] === 'merge'), ok);
    const notes = result.notes.filter((line) => line.includes('仓库身份未核验'));
    if (!prUrl || remoteUrl === remote) {
      assert.equal(notes.length, 1, result.notes.join(' '));
      assert.ok(notes[0].includes('PR 地址 ' + (prUrl ? 'github.com/team/project' : '缺失')));
      assert.ok(notes[0].includes('抓取远端 ' + (remoteUrl === remote ? '地址格式未识别，未回显' : 'github.com/team/project')));
      assert.ok(!notes[0].includes(remote));
      const reason = notes[0].split('（')[0];
      if (!prUrl) assert.match(reason, /PR 地址/);
      if (remoteUrl === remote) assert.match(reason, /抓取远端/);
    } else assert.deepEqual(notes, []);
    if (!ok) {
      assert.ok(result.problems.join(' ').includes('PR 属于 github.com/another/project，抓取的远端指向 github.com/team/project，不经队列合并'));
      assert.ok(gh.calls.every((args) => args[0] === 'pr' && args[1] === 'view'));
    }
  }
  git(remote, ['update-ref', 'refs/heads/main', bases[1]]);
  let reads = 0;
  const gh = ciGh(() => ciView(head, [greenCheck], { url: reads++ ? other : url }));
  const result = gate.mergeWithUpdate({ root, pr: '7', gh, git: localFetch('https://github.com/team/project.git') });
  assert.equal(result.ok, false);
  assert.ok(result.problems.join(' ').includes('PR 属于 github.com/another/project'));
  assert.ok(gh.calls.every((args) => args[1] === 'view'));
});

test('F4：队列成功和抓取失败时均不回显地址中的凭据', async () => {
  const { root, head } = await remoteRepo(0);
  const helper = 'ext::https://user:SECRET@example.com/x.git';
  const https = 'https://user:SECRET@example.com/x.git';
  for (const [remoteUrl, url] of [[helper, https], [https, helper]]) {
    for (const failFetch of [false, true]) {
      const gh = ciGh(ciView(head, [greenCheck], { url }), { merge: () => success });
      const result = gate.mergeWithUpdate({ root, pr: '7', gh, git(cwd, args) {
        if (args.join(' ') === 'remote get-url origin') return { ok: true, out: remoteUrl };
        if (failFetch && args[0] === 'fetch') return { ok: false, err: '无法抓取 ' + remoteUrl };
        return runGit(cwd, args);
      } });
      assert.equal(result.ok, !failFetch);
      assert.doesNotMatch([...result.notes, ...result.problems].join('\n'), /SECRET/);
      assert.ok(result.notes.includes('仓库身份未核验：无法解析PR 地址与抓取远端（PR 地址 地址格式未识别，未回显，抓取远端 地址格式未识别，未回显）'));
      if (failFetch) assert.match(result.problems.join(' '), /git fetch 失败/);
    }
  }
});

test('R2 C-M1：等 CI 后同一提交改投其他分支，锁内拒绝且不发合并请求', async () => {
  const { root, head } = await remoteRepo(0);
  const gh = ciGh(() => ciView(head, [greenCheck], {
    baseRefName: heldLocks(root).includes('pr-7') ? 'release' : 'main',
  }), { merge: () => success });
  const result = gate.mergeWithUpdate({ root, pr: '7', gh });
  assert.equal(result.ok, false);
  assert.match(result.problems.join(' '), /目标分支已变为 release，与队列核对的 main 不一致/);
  assert.ok(gh.calls.every((args) => args[1] !== 'merge'));
});

test('R3 C-H1：队列遇非标准基准映射时停止并释放锁', async () => {
  const { root, head } = await remoteRepo(0);
  git(root, ['config', '--add', 'remote.origin.fetch', '^refs/heads/main']);
  const gh = ciGh(ciView(head));
  const result = gate.mergeWithUpdate({ root, pr: '7', gh });
  assert.equal(result.ok, false);
  assert.match(result.problems.join(' '), /refs\/remotes\/origin\/main.*标准配置/);
  assert.deepEqual(gh.calls, []);
  assert.equal(withLock(root, 'merge-queue', () => true), true);
});

test('R3 K-M1：队列按剩余预算终止阻塞的查询子进程，随后可再次取锁', async () => {
  const { root, head } = await remoteRepo(0);
  const cli = ciCli(root, 'merge', ['7', '--update', '--wait-ci=0.008'], [ciView(head)],
    { env: { EK_TEST_BLOCK_CI: '1' } });
  const blocked = cli.calls.find((call) => call.error === 'ETIMEDOUT');
  assert.ok(blocked, cli.message);
  assert.deepEqual(blocked.locks, ['merge-queue']);
  assert.ok(blocked.timeout > 0 && blocked.timeout <= 480, JSON.stringify(blocked));
  assert.equal(blocked.killSignal, 'SIGKILL');
  assert.ok(blocked.elapsed < 4000, '阻塞进程未在超时后及时退出：' + blocked.elapsed + ' 毫秒');
  assert.equal(cli.status, 1);
  assert.match(cli.message, /等待 CI 超时.*CI 查询在剩余预算内没有返回/);
  assert.equal(merged(cli).length, 0);
  assert.equal(withLock(root, 'merge-queue', () => true), true);
});

test('R2 C-M2：队列首个 CI 查询超时后释放锁，可再次取得', async () => {
  const { root, head } = await remoteRepo(0);
  const view = ciGh(ciView(head), { merge: () => success });
  let reads = 0;
  const gh = (args) => {
    if (reads++ === 1) throw Object.assign(new Error('查询超时'), { code: 'EK_GH_TIMEOUT' });
    return view(args);
  };
  const result = gate.mergeWithUpdate({ root, pr: '7', gh });
  assert.equal(result.ok, false);
  assert.match(result.problems.join(' '), /CI 查询在剩余预算内没有返回/);
  assert.ok(view.calls.every((args) => args[1] !== 'merge'));
  assert.equal(withLock(root, 'merge-queue', () => true), true);
});

test('updatedHead 查询阻塞或超时时返回失败并释放队列锁，且按剩余预算约束查询', async () => {
  for (const mode of ['ETIMEDOUT', 'EK_GH_TIMEOUT']) {
    const { root, remote, bases, heads } = await remoteRepo(1);
    git(remote, ['update-ref', 'refs/heads/main', bases[1]]);
    const clock = ciClock();
    const budgets = [];
    let afterUpdate = false;
    let polls = 0;
    let mergedCount = 0;
    const gh = (args, _cwd, opts) => {
      if (args[0] === 'api') {
        afterUpdate = true;
        git(remote, ['update-ref', 'refs/pull/7/head', heads[1]]);
        return success;
      }
      if (args[0] === 'pr' && args[1] === 'merge') { mergedCount++; return success; }
      if (args[0] === 'pr' && args[1] === 'view') {
        if (!afterUpdate) return { status: 0, stdout: JSON.stringify(ciView(heads[0])), stderr: '' };
        budgets.push(opts?.timeoutMs);
        if (polls++ === 0) return { status: 0, stdout: JSON.stringify(ciView(heads[0])), stderr: '' };
        if (mode === 'ETIMEDOUT') return { error: Object.assign(new Error('超时'), { code: 'ETIMEDOUT' }) };
        throw Object.assign(new Error('查询超时'), { code: 'EK_GH_TIMEOUT' });
      }
      throw new Error('意外的 gh 调用：' + args.join(' '));
    };
    const result = gate.mergeWithUpdate({ root, pr: '7', gh, ...clock });
    assert.equal(result.ok, false, mode);
    assert.deepEqual(budgets, [60000, 40000], mode);
    assert.match(result.problems.join(' '), /更新后确认超时.*剩余预算/, mode);
    assert.equal(mergedCount, 0, mode);
    assert.deepEqual(heldLocks(root), [], mode);
    assert.equal(withLock(root, 'merge-queue', () => true), true, mode);
  }
});

test('updatedHead 超过 60 秒截止才返回新头时不接受并释放队列锁', async () => {
  const { root, remote, bases, heads } = await remoteRepo(1);
  git(remote, ['update-ref', 'refs/heads/main', bases[1]]);
  const clock = ciClock();
  let afterUpdate = false;
  let mergedCount = 0;
  const gh = (args) => {
    if (args[0] === 'api') {
      afterUpdate = true;
      git(remote, ['update-ref', 'refs/pull/7/head', heads[1]]);
      return success;
    }
    if (args[0] === 'pr' && args[1] === 'merge') { mergedCount++; return success; }
    if (args[0] === 'pr' && args[1] === 'view') {
      if (!afterUpdate) return { status: 0, stdout: JSON.stringify(ciView(heads[0])), stderr: '' };
      clock.sleep(60001);
      return { status: 0, stdout: JSON.stringify(ciView(heads[1])), stderr: '' };
    }
    throw new Error('意外的 gh 调用：' + args.join(' '));
  };
  const result = gate.mergeWithUpdate({ root, pr: '7', gh, ...clock });
  assert.equal(result.ok, false);
  assert.match(result.problems.join(' '), /更新后确认超时.*上限之后/);
  assert.equal(mergedCount, 0);
  assert.deepEqual(heldLocks(root), []);
  assert.equal(withLock(root, 'merge-queue', () => true), true);
});

test('GitHub 抓取远端绑定所有 PR 查询、更新分支和最终合并', async () => {
  const r = await exercise({ remoteUrl: 'https://github.com/Team/Project.git', prUrl: 'https://github.com/team/project/pull/7' });
  assert.equal(r.result.ok, true, r.result.problems.join('\n'));
  assert.equal(r.result.head, r.heads[1]);
  assert.equal(r.updates.length, 1);
  assert.equal(r.merges.length, 1);
  assert.deepEqual(r.updates[0].args, ['api', '--method', 'PUT', 'repos/team/project/pulls/7/update-branch',
    '-f', 'expected_head_sha=' + r.heads[0], '--hostname', 'github.com']);
  for (const args of r.calls.filter((args) => args[0] === 'pr')) {
    assert.deepEqual(args.slice(-2), ['--repo', 'github.com/team/project'], args.join(' '));
  }
});

test('等 CI 期间抓取远端改变时终止队列合并', async (t) => {
  const { root, head, remote } = await remoteRepo(0);
  const initial = 'https://github.com/team/project.git';
  for (const [label, changed, displayed] of [
    ['另一个 GitHub 仓库', 'https://user:SECRET@github.com/team/other.git', 'github.com/team/other'],
    ['本地路径', remote, '地址格式未识别，未回显'],
    ['无法解析的地址', 'invalid address SECRET', '地址格式未识别，未回显'],
  ]) {
    await t.test(label, () => {
      const clock = ciClock();
      const gh = ciGh(() => ciView(head, clock.now() ? [greenCheck] : [pendingCheck],
        { url: 'https://github.com/team/project/pull/7' }), { merge: () => success });
      const result = gate.mergeWithUpdate({ root, pr: '7', gh, ...clock,
        git: (cwd, args) => localFetch(clock.now() ? changed : initial)(cwd, args) });
      assert.ok(clock.sleeps.length > 0, '远端在 CI 等待期间切换');
      assert.equal(result.ok, false);
      const problems = result.problems.join('\n');
      assert.match(problems, /抓取远端的仓库身份在排队期间变化/);
      assert.ok(problems.includes(displayed), problems);
      assert.ok(![...result.problems, ...result.notes].some((line) => line.includes(changed) || line.includes('SECRET')));
      assert.ok(gh.calls.every((args) => args[1] !== 'merge'));
    });
  }
});
