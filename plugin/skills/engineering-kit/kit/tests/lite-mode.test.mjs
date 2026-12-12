// 轻量模式（mode=lite）与严格模式（mode=strict）双模式行为测试。
// 业务含义：lite 模式保证开发期功能分支自由推送、关闭编辑钩子和导出注释干扰、同时继续硬保护主干分支；
// 老项目未写 mode 时保持 strict 兼容，改回 mode=strict 可一键回退。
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

test('hooks：lite 模式放行 post-edit 与 gh pr merge，仍拦截 --no-verify 绕过钩子', () => {
  const { dir } = makeLiteRepo('lite');
  try {
    const editRes = spawnSync(process.execPath, [HOOK_POST_EDIT], {
      input: JSON.stringify({ cwd: dir, tool_input: { file_path: path.join(dir, 'src/a.mjs') } }),
      encoding: 'utf8',
    });
    assert.equal(editRes.status, 0);

    const mergeRes = spawnSync(process.execPath, [HOOK_PRE_BASH], {
      input: JSON.stringify({ cwd: dir, tool_name: 'Bash', tool_input: { command: 'gh pr merge 12 --squash' } }),
      encoding: 'utf8',
    });
    assert.equal(mergeRes.status, 0);

    const bypassRes = spawnSync(process.execPath, [HOOK_PRE_BASH], {
      input: JSON.stringify({ cwd: dir, tool_name: 'Bash', tool_input: { command: 'git push --no-verify' } }),
      encoding: 'utf8',
    });
    assert.equal(bypassRes.status, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
