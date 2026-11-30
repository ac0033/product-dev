// 基准分支保护取已提交的策略，并按一次推送的远端目标逐项判定。
import assert from 'node:assert/strict';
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

function blocked(result, branch, cause) {
  const problem = result.problems.find((p) => p.includes(`不允许直接推送基准分支 ${branch}`));
  assert.ok(problem, `应指出受保护的 ${branch}，实际问题：${JSON.stringify(result.problems)}`);
  assert.equal(result.ok, false);
  assert.match(problem, cause);
  assert.match(problem, /功能分支.*PR.*merge\.mjs/);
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
  blocked(verifyPush({ root, stdin: update(root) }), 'main', /protectBase 已开启/);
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
  blocked(verifyPush({ root, stdin: deletion(root, 'refs/heads/main') }), 'main', /protectBase 已开启/);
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

for (const [remote, target] of [['origin', 'origin'], ['team', 'team/origin']]) {
  test(`R2 C-H1：按 ${remote} 的 fetch 映射保护 main 的更新和删除`, () => {
    const base = 'refs/remotes/' + target + '/main';
    const root = repo({ reviewFlow: 'pr', base });
    git(root, ['remote', 'add', remote, '.']);
    if (remote === 'team') git(root, ['config', 'remote.team.fetch', '+refs/heads/*:refs/remotes/team/origin/*']);
    git(root, ['update-ref', base, 'main']);
    assert.deepEqual(splitRemoteRef(root, base), { remote, branch: 'main' });
    for (const action of [update, deletion]) {
      blocked(verifyPush({ root, stdin: action(root, 'refs/heads/main') }), 'main', /复审流程为 pr/);
      allowed(verifyPush({ root, stdin: action(root, 'refs/heads/origin/main') }));
    }
  });
}

test('R2 C-H1：代入通配部分后判定源引用是否属于分支', () => {
  const root = tmpRepo();
  git(root, ['remote', 'add', 'team', '.']);
  git(root, ['config', 'remote.team.fetch', '+refs/*/stable:refs/remotes/team/*-stable']);
  assert.deepEqual(splitRemoteRef(root, 'refs/remotes/team/heads/release-stable'), { remote: 'team', branch: 'release/stable' });
  assert.throws(() => splitRemoteRef(root, 'refs/remotes/team/tags/release-stable'), /无法唯一确定/);
});

for (const kind of ['两个远端', '同一远端两条映射', '没有分支映射']) {
  test('R2 C-H1：' + kind + '时说明命中情况并拒绝整批推送', () => {
    const base = 'refs/remotes/team/main';
    const root = repo({ reviewFlow: 'pr', base });
    git(root, ['remote', 'add', 'team', '.']);
    if (kind === '两个远端') {
      git(root, ['remote', 'add', 'other', '.']);
      git(root, ['config', 'remote.other.fetch', 'refs/heads/trunk:' + base]);
    } else if (kind === '同一远端两条映射') {
      git(root, ['config', '--add', 'remote.team.fetch', 'refs/heads/trunk:' + base]);
    } else {
      git(root, ['config', 'remote.team.fetch', 'refs/tags/*:refs/remotes/team/*']);
    }
    git(root, ['update-ref', base, 'main']);
    const check = (e) => {
      assert.ok(e.message.includes(base), e.message);
      assert.match(e.message, /无法唯一确定.*modules\.gate\.base.*refs\/heads.*fetch refspec/);
      if (kind === '没有分支映射') assert.match(e.message, /无映射|命中.*无|映射.*无/);
      else {
        assert.match(e.message, /team.*main/);
        assert.ok(e.message.includes(kind === '两个远端' ? 'other' : 'team'));
        assert.match(e.message, /trunk/);
      }
      return true;
    };
    assert.throws(() => splitRemoteRef(root, base), check);
    assert.throws(() => verifyPush({ root, stdin: update(root, 'refs/heads/topic') + deletion(root, 'refs/heads/old') }), check);
  });
}
