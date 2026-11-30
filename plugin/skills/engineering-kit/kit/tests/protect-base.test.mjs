// 基准分支保护取已提交的策略，并按一次推送的远端目标逐项判定。
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { toProfile } from '../gate/config.mjs';
import { splitRemoteRef } from '../gate/lib.mjs';
import { verifyPush } from '../gate/verify.mjs';
import { commitAll, git, TEST_CONFIG, tmpRepo, write } from './helpers.mjs';

const zero = '0'.repeat(40);

function setGate(root, gate) {
  const config = toProfile(TEST_CONFIG);
  Object.assign(config.modules.gate, gate);
  write(root, 'engineering.config.json', JSON.stringify(config));
}

function repo(gate) {
  const root = tmpRepo();
  setGate(root, { base: 'main', ...gate });
  commitAll(root, '基准配置');
  git(root, ['checkout', '-qb', 'feat']);
  commitAll(root, '候选提交');
  return root;
}

function update(root, target = 'refs/heads/main') {
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const base = git(root, ['rev-parse', 'main']).trim();
  return `refs/heads/feat ${head} ${target} ${base}\n`;
}

function deletion(root, target) {
  const base = git(root, ['rev-parse', 'main']).trim();
  return `(delete) ${zero} ${target} ${base}\n`;
}

function blocked(result, branch, cause, flow = 'pr') {
  const problem = result.problems.find((p) => p.includes(`不允许直接推送基准分支 ${branch}`));
  assert.ok(problem, `应指出受保护的 ${branch}，实际问题：${JSON.stringify(result.problems)}`);
  assert.equal(result.ok, false);
  assert.match(problem, cause);
  if (flow === 'pr') {
    assert.match(problem, /功能分支.*PR.*merge\.mjs/);
  } else {
    assert.match(problem, /功能分支.*PR.*项目约定的合并入口/);
    assert.doesNotMatch(problem, /merge\.mjs/);
  }
  assert.match(problem, /PR.*modules\.gate\.protectBase.*false/);
}

function allowed(result) {
  assert.deepEqual(result.problems, []);
  assert.equal(result.ok, true);
}

test('B8：pr 流程默认拦截对基准分支的更新', () => {
  const root = repo({ reviewFlow: 'pr' });
  blocked(verifyPush({ root, stdin: update(root) }), 'main', /复审流程为 pr/);
});

test('B8：pre-push 流程默认放行对基准分支的更新', () => {
  const root = repo({ reviewFlow: 'pre-push' });
  allowed(verifyPush({ root, stdin: update(root) }));
});

test('B8：显式 true 在 pre-push 流程拦截更新', () => {
  const root = repo({ reviewFlow: 'pre-push', protectBase: true });
  blocked(verifyPush({ root, stdin: update(root) }), 'main', /protectBase 已开启/, 'pre-push');
});

test('B8：显式 false 在 pr 流程放行更新', () => {
  const root = repo({ reviewFlow: 'pr', protectBase: false });
  allowed(verifyPush({ root, stdin: update(root) }));
});

test('B8：纯删除批次也逐项检查基准分支', () => {
  const root = repo({ reviewFlow: 'pr' });
  const stdin = deletion(root, 'refs/heads/old') + deletion(root, 'refs/heads/main');
  blocked(verifyPush({ root, stdin }), 'main', /复审流程为 pr/);
});

for (const [name, ref] of [['同名标签', 'refs/tags/main'], ['其他分支', 'refs/heads/topic/main']]) {
  test(`B8：保护开启时放行${name}`, () => {
    const root = repo({ reviewFlow: 'pr' });
    allowed(verifyPush({ root, stdin: update(root, ref) }));
  });
}

test('B8：显式远端基准去掉远端名前缀并保留分支全名', () => {
  const root = repo({ reviewFlow: 'pr', base: 'origin/release/stable' });
  git(root, ['remote', 'add', 'origin', '.']);
  git(root, ['update-ref', 'refs/remotes/origin/release/stable', 'main']);
  blocked(verifyPush({ root, stdin: update(root, 'refs/heads/release/stable') }), 'release/stable', /复审流程为 pr/);
});

test('B8：auto 取 origin/HEAD 指向的分支', () => {
  const root = repo({ reviewFlow: 'pr', base: 'auto' });
  git(root, ['remote', 'add', 'origin', '.']);
  git(root, ['update-ref', 'refs/remotes/origin/trunk', 'main']);
  git(root, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk']);
  blocked(verifyPush({ root, stdin: update(root, 'refs/heads/trunk') }), 'trunk', /复审流程为 pr/);
});

test('B8：auto 解析为空树时放行删除', () => {
  const root = tmpRepo();
  setGate(root, { base: 'auto', reviewFlow: 'pr' });
  allowed(verifyPush({ root, stdin: `(delete) ${zero} refs/heads/main ${'1'.repeat(40)}\n` }));
});

test('B8：功能分支关闭保护仍按基准提交上的 true 拦截', () => {
  const root = repo({ reviewFlow: 'pre-push', protectBase: true });
  setGate(root, { base: 'main', reviewFlow: 'pre-push', protectBase: false });
  commitAll(root, '分支修改保护设置');
  blocked(verifyPush({ root, stdin: deletion(root, 'refs/heads/main') }), 'main', /protectBase 已开启/, 'pre-push');
});

test('C-H1：远端名含斜杠时只保护其 fetch refspec 对应的基准分支', () => {
  const base = 'refs/remotes/team/origin/main';
  const root = repo({ reviewFlow: 'pr', base });
  git(root, ['remote', 'add', 'team/origin', '.']);
  git(root, ['config', 'remote.team.url', '.']); // 兼容旧仓库中已存在的重叠远端名
  git(root, ['update-ref', base, 'main']);
  assert.deepEqual(splitRemoteRef(root, base), { remote: 'team/origin', branch: 'main' });
  for (const action of [update, deletion]) {
    blocked(verifyPush({ root, stdin: action(root, 'refs/heads/main') }), 'main', /复审流程为 pr/);
    allowed(verifyPush({ root, stdin: action(root, 'refs/heads/origin/main') }));
  }
});

test('C-H1：跟踪引用找不到对应远端时拒绝放行', () => {
  const base = 'refs/remotes/gone/main';
  const root = repo({ reviewFlow: 'pr', base });
  git(root, ['update-ref', base, 'main']);
  assert.throws(() => verifyPush({ root, stdin: deletion(root, 'refs/heads/topic') }), /远端/);
});

test('C-H1：远端 HEAD 不能指明分支时拒绝放行', () => {
  const root = repo({ reviewFlow: 'pr', base: 'origin/HEAD' });
  git(root, ['remote', 'add', 'origin', '.']);
  git(root, ['update-ref', 'refs/remotes/origin/HEAD', 'main']);
  assert.throws(() => verifyPush({ root, stdin: deletion(root, 'refs/heads/main') }), /无法确定/);
});

test('K-M4：工作区配置损坏时仍放行纯标签删除', () => {
  const root = repo({ reviewFlow: 'pr' });
  write(root, 'engineering.config.json', '{');
  allowed(verifyPush({ root, stdin: deletion(root, 'refs/tags/main') }));
  assert.throws(() => verifyPush({ root, stdin: deletion(root, 'refs/tags/main') + deletion(root, 'refs/heads/main') }), /JSON/);
});

test('R3 C-H1：标准 origin 只保护 main，无关远端映射不影响推送', () => {
  const base = 'refs/remotes/origin/main';
  const root = repo({ reviewFlow: 'pr', base });
  git(root, ['remote', 'add', 'origin', '.']);
  git(root, ['config', 'remote.origin.fetch', 'refs/heads/*:refs/remotes/origin/*']);
  git(root, ['remote', 'add', 'other', '.']);
  git(root, ['config', '--add', 'remote.other.fetch', '^refs/heads/main']);
  git(root, ['config', '--add', 'remote.other.fetch', 'refs/tags/*:refs/tags/*']);
  git(root, ['config', '--add', 'remote.other.fetch', 'refs/heads/topic']);
  git(root, ['config', '--add', 'remote.other.fetch', 'refs/heads/topic:']);
  git(root, ['update-ref', base, 'main']);
  assert.deepEqual(splitRemoteRef(root, base), { remote: 'origin', branch: 'main' });
  for (const action of [update, deletion]) {
    blocked(verifyPush({ root, stdin: action(root, 'refs/heads/main') }), 'main', /复审流程为 pr/);
    allowed(verifyPush({ root, stdin: action(root, 'refs/heads/origin/main') }));
  }
});

test('F4：其他远端的短名 fetch 目标使整批分支推送被拒', () => {
  const base = 'refs/remotes/origin/main';
  const root = repo({ reviewFlow: 'pr', base });
  git(root, ['remote', 'add', 'origin', '.']);
  git(root, ['update-ref', base, 'main']);
  git(root, ['remote', 'add', 'other', '.']);
  const stdin = update(root, 'refs/heads/topic') + deletion(root, 'refs/heads/old');
  for (const spec of ['+refs/heads/*:remotes/origin/*', '+refs/heads/trunk:remotes/origin/main',
    'refs/heads/trunk:heads/x', 'refs/heads/trunk:x']) {
    git(root, ['config', '--replace-all', 'remote.other.fetch', spec]);
    const check = (error) => {
      for (const part of [base, 'other', spec, 'fetch 目标不是完整 refs/ 写法，无法确定受保护的远端分支',
        '请在 modules.gate.base 写成 refs/heads/<分支名>，或把该远端的 fetch refspec 改回标准形式']) {
        assert.ok(error.message.includes(part), error.message);
      }
      return true;
    };
    assert.throws(() => verifyPush({ root, stdin }), check);
    // 即使前面的映射已命中，也须识别并报告后面的短名。
    git(root, ['config', 'remote.other.fetch', 'refs/heads/trunk:' + base]);
    git(root, ['config', '--add', 'remote.other.fetch', spec]);
    assert.throws(() => splitRemoteRef(root, base), check);
  }
});

for (const [kind, remote, fetch, add] of [
  ['自定义目标前缀', 'team', '+refs/heads/*:refs/remotes/team/origin/*', false],
  ['自定义源和目标通配', 'team', '+refs/*/stable:refs/remotes/team/*-stable', false],
  ['没有分支映射', 'team', 'refs/tags/*:refs/remotes/team/*', false],
  ['同一远端两条映射', 'team', 'refs/heads/trunk:refs/remotes/team/main', true],
  ['同一远端含负映射', 'team', '^refs/heads/main', true],
  ['其他远端完整源', 'other', 'refs/heads/trunk:refs/remotes/team/main', false],
  ['其他远端简写源', 'other', '+main:refs/remotes/team/main', false],
  ['其他远端通配目标', 'other', '+refs/tags/*:refs/remotes/team/m*n', false],
  ['两个标准远端前缀重叠', 'team/origin', '+refs/heads/*:refs/remotes/team/origin/*', false],
]) {
  test('R3 C-H1：' + kind + '时拒绝整批分支推送', () => {
    let base = 'refs/remotes/team/main';
    if (kind === '自定义目标前缀' || remote === 'team/origin') base = 'refs/remotes/team/origin/main';
    if (kind === '自定义源和目标通配') base = 'refs/remotes/team/heads/release-stable';
    const root = repo({ reviewFlow: 'pr', base });
    git(root, ['remote', 'add', 'team', '.']);
    if (remote !== 'team') git(root, ['config', 'remote.' + remote + '.url', '.']);
    git(root, ['config', ...(add ? ['--add'] : []), 'remote.' + remote + '.fetch', fetch]);
    git(root, ['update-ref', base, 'main']);
    const check = (error) => {
      assert.ok(error.message.includes(base), error.message);
      assert.match(error.message, remote === 'team' ? /标准配置/ : /同一引用|多个远端/);
      assert.ok(error.message.includes('请在 modules.gate.base 写成 refs/heads/<分支名>，或把该远端的 fetch refspec 改回标准形式'));
      return true;
    };
    assert.throws(() => splitRemoteRef(root, base), check);
    assert.throws(() => verifyPush({ root, stdin: update(root, 'refs/heads/topic') + deletion(root, 'refs/heads/old') }), check);
  });
}

test('本地短分支名 release/HEAD 正常保护该分支，不当作远端符号 HEAD', () => {
  const root = repo({ reviewFlow: 'pr', base: 'release/HEAD' });
  git(root, ['branch', 'release/HEAD', 'main']);
  for (const action of [update, deletion]) {
    blocked(verifyPush({ root, stdin: action(root, 'refs/heads/release/HEAD') }), 'release/HEAD', /复审流程为 pr/);
    allowed(verifyPush({ root, stdin: action(root, 'refs/heads/main') }));
  }
});

test('显式远端符号 HEAD 仍按指向的远端分支保护', () => {
  const root = repo({ reviewFlow: 'pr', base: 'origin/HEAD' });
  git(root, ['remote', 'add', 'origin', '.']);
  git(root, ['update-ref', 'refs/remotes/origin/trunk', 'main']);
  git(root, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/trunk']);
  blocked(verifyPush({ root, stdin: update(root, 'refs/heads/trunk') }), 'trunk', /复审流程为 pr/);
  allowed(verifyPush({ root, stdin: update(root, 'refs/heads/main') }));
});

test('基准分支拦截指引按生效的 reviewFlow 区分 merge.mjs 与项目约定的合并入口', () => {
  const prRoot = repo({ reviewFlow: 'pr', protectBase: true });
  blocked(verifyPush({ root: prRoot, stdin: update(prRoot) }), 'main', /protectBase 已开启/, 'pr');
  const prePushRoot = repo({ reviewFlow: 'pre-push', protectBase: true });
  blocked(verifyPush({ root: prePushRoot, stdin: update(prePushRoot) }), 'main', /protectBase 已开启/, 'pre-push');
});

test('symbolic-ref 正常非符号引用（退出码 1）仍正确映射，非 1 异常时拒绝整批分支推送', () => {
  const base = 'refs/remotes/origin/main';
  const root = repo({ reviewFlow: 'pr', base });
  git(root, ['remote', 'add', 'origin', '.']);
  git(root, ['update-ref', base, 'main']);
  blocked(verifyPush({ root, stdin: update(root, 'refs/heads/main') }), 'main', /复审流程为 pr/);
  allowed(verifyPush({ root, stdin: update(root, 'refs/heads/topic') }));
  const originalSpawn = childProcess.spawnSync;
  let intercepted = 0;
  try {
    childProcess.spawnSync = (cmd, args, opts) => {
      if (cmd === 'git' && Array.isArray(args) && args.includes('symbolic-ref')) {
        intercepted++;
        return { status: 128, stdout: '', stderr: 'fatal: bad ref refs/remotes/origin/main\n' };
      }
      return originalSpawn(cmd, args, opts);
    };
    syncBuiltinESMExports();
    for (const stdin of [
      update(root, 'refs/heads/topic') + deletion(root, 'refs/heads/old'),
      deletion(root, 'refs/heads/old'),
    ]) {
      assert.throws(
        () => verifyPush({ root, stdin }),
        (err) => err.message.includes('无法确定基准分支') && err.message.includes('fatal: bad ref refs/remotes/origin/main'),
      );
    }
  } finally {
    childProcess.spawnSync = originalSpawn;
    syncBuiltinESMExports();
  }
  assert.ok(intercepted >= 2, '确实拦截到 symbolic-ref 调用');
});

test('symbolic-ref 静默退出 1 但引用已被并发删除时，拒绝整批分支推送（含混合更新与纯删除）', () => {
  const base = 'refs/remotes/origin/main';
  for (const makeStdin of [
    (root) => update(root, 'refs/heads/topic') + deletion(root, 'refs/heads/old'),
    (root) => deletion(root, 'refs/heads/old'),
  ]) {
    const root = repo({ reviewFlow: 'pr', base });
    git(root, ['remote', 'add', 'origin', '.']);
    git(root, ['update-ref', base, 'main']);
    const stdin = makeStdin(root);
    const originalSpawn = childProcess.spawnSync;
    let deletedOnSymbolic = 0;
    try {
      childProcess.spawnSync = (cmd, args, opts) => {
        if (cmd === 'git' && Array.isArray(args) && args.includes('symbolic-ref')) {
          deletedOnSymbolic++;
          const del = originalSpawn('git', ['update-ref', '-d', base], { cwd: root, encoding: 'utf8' });
          assert.equal(del.status, 0, del.stderr);
          return { status: 1, stdout: '', stderr: '' };
        }
        return originalSpawn(cmd, args, opts);
      };
      syncBuiltinESMExports();
      assert.throws(
        () => verifyPush({ root, stdin }),
        (err) => err.message.includes('无法确定基准分支') && /消失|不可读/.test(err.message),
      );
    } finally {
      childProcess.spawnSync = originalSpawn;
      syncBuiltinESMExports();
    }
    assert.equal(deletedOnSymbolic, 1);
  }
});
