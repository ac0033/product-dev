// B4/B5 用真实的第一父提交链、合并树和登记记录检验沿用。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import * as lib from '../gate/lib.mjs';
import { mergePr } from '../gate/merge.mjs';
import { closeRound, recordReview, writeRisks } from '../gate/review.mjs';
import { ciPrRepo, ciReviewOptions, ciGh, ciView, greenCheck, commitAll, finding, git, write } from './helpers.mjs';

const tip = (root, rev = 'HEAD') => git(root, ['rev-parse', rev]).trim();
function commit(root, file, message) {
  write(root, file, message + '\n');
  commitAll(root, message);
  return tip(root);
}
function advance(root, file = 'upstream.txt', message = '主干更新') {
  git(root, ['switch', 'main']);
  const sha = commit(root, file, message);
  git(root, ['switch', 'feat']);
  return sha;
}
function mergeMain(root) {
  git(root, ['merge', '--no-ff', '--no-edit', 'main']);
  return tip(root);
}
function chain(root, from, to, allowDocs = false) {
  return lib.reuseChain(root, from, to, lib.loadConfig(root), { allowDocs });
}
function refused(result, sha, reason) {
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.ok(result.why.includes(sha.slice(0, 12)), result.why);
  assert.match(result.why, reason);
}
async function register(root, head, kind, data) {
  const res = await recordReview(ciReviewOptions(root, head, kind, data));
  assert.equal(res.ok, true, res.message);
}
function merge(root, head, checks) {
  const gh = ciGh(ciView(head, checks), { merge: () => ({ status: 0, stdout: '', stderr: '' }) });
  const result = mergePr({ root, pr: '7', gh });
  assert.equal(gh.calls.some((args) => args[1] === 'merge'), result.ok);
  return result;
}

test('B4：记录已是最终提交时链为空', () => {
  const { root, head } = ciPrRepo();
  const r = chain(root, head, head);
  assert.equal(r.ok, true);
  assert.deepEqual(r.steps, []);
});

test('B4：连续两次干净合入按从旧到新列出两步', () => {
  const { root, head } = ciPrRepo();
  const main1 = advance(root);
  const first = mergeMain(root);
  const main2 = advance(root, 'second.txt', '主干第二次更新');
  const last = mergeMain(root);
  assert.equal(lib.supportsMergeTreeWrite(root), true);
  for (const [sha, base] of [[first, main1], [last, main2]]) {
    assert.equal(lib.cleanMainMerge(root, sha, base).clean, true);
  }
  const r = chain(root, head, last);
  assert.equal(r.ok, true, r.why);
  assert.deepEqual(r.steps, [{ sha: first, kind: 'merge' }, { sha: last, kind: 'merge' }]);
});

test('B4：只改文档与合入交替时仅允许文档的链可沿用', () => {
  const { root, head } = ciPrRepo();
  const docs = commit(root, 'docs/guide.md', '文档修订');
  advance(root);
  const merged = mergeMain(root);
  const last = commit(root, 'docs/next.md', '文档补充');
  const r = chain(root, head, last, true);
  assert.equal(r.ok, true, r.why);
  assert.deepEqual(r.steps, [{ sha: docs, kind: 'docs' }, { sha: merged, kind: 'merge' }, { sha: last, kind: 'docs' }]);
  refused(chain(root, head, last), docs, /文档|单父|合入|合并/);
});

test('B4：合并入口沿用双审并写明两端提交和合并树依据', async () => {
  const { root, head } = ciPrRepo();
  for (const kind of ['code', 'consistency']) await register(root, head, kind);
  advance(root);
  const last = mergeMain(root);
  const r = merge(root, last);
  assert.equal(r.ok, true, r.problems.join('\n'));
  for (const name of [/代码复审/, /一致性审/]) {
    const note = r.notes.find((s) => name.test(s) && s.includes('沿用'));
    assert.ok(note, r.notes.join('\n'));
    for (const fact of [head.slice(0, 12), last.slice(0, 12), '干净合入主干', 'git merge-tree']) assert.ok(note.includes(fact), note);
  }
});

test('B4：交替链只使一致性审过期', async () => {
  const { root, head } = ciPrRepo();
  for (const kind of ['code', 'consistency']) await register(root, head, kind);
  advance(root);
  mergeMain(root);
  const last = commit(root, 'docs/note.md', '文档');
  const r = merge(root, last);
  assert.equal(r.ok, false);
  assert.ok(r.notes.some((s) => /沿用.*代码复审/.test(s)));
  assert.match(r.problems.join('\n'), /一致性审.*过期/);
  assert.ok(r.problems.join('\n').includes(last.slice(0, 12)));
});

test('B4：沿用双审仍要求最终提交的 CI 成功', async () => {
  const { root, head } = ciPrRepo();
  for (const kind of ['code', 'consistency']) await register(root, head, kind);
  advance(root);
  const last = mergeMain(root);
  const r = merge(root, last, [{ ...greenCheck, conclusion: 'FAILURE' }]);
  assert.equal(r.ok, false);
  assert.match(r.problems.join('\n'), /unit/);
});

async function closedRepo() {
  const { root, head } = ciPrRepo({ roundClosure: 'fix-and-record', maxReviewRounds: 1 });
  await register(root, head, 'code', { verdict: 'fail', findings: [finding({ files: ['src/dedup.ts'] })] });
  await register(root, head, 'consistency');
  const fix = commit(root, 'src/dedup.ts', '// 修复空数组返回值\nexport const dedup = (items) => [...new Set(items)];');
  const opts = { root, pr: '7', summary: '已核对修复和风险登记' };
  const risks = await writeRisks({ ...opts, gh: ciGh(ciView(fix)), fixedIn: [], sharedSummary: ['code:M1=空数组已修复'] });
  assert.equal(risks.ok, true, risks.message);
  commitAll(root, '提交风险登记');
  const closed = await closeRound({ ...opts, gh: ciGh(ciView(tip(root))) });
  assert.equal(closed.ok, true, closed.message);
  return root;
}

test('B4：真实收口记录允许干净合入与文档交替', async () => {
  const root = await closedRepo();
  advance(root);
  mergeMain(root);
  const doc = commit(root, 'docs/note.md', '补充说明');
  const clean = merge(root, doc);
  assert.equal(clean.ok, true, clean.problems.join('\n'));
});

test('B5：收口后有普通代码提交则记录过期', async () => {
  const root = await closedRepo();
  const dirty = commit(root, 'src/new.ts', 'export const unrelated = true;');
  const stale = merge(root, dirty);
  assert.equal(stale.ok, false);
  assert.match(stale.problems.join('\n'), /收口/);
});

test('B5：两个分支改同一行，人工解决冲突后拒绝沿用', () => {
  const { root } = ciPrRepo();
  const from = commit(root, 'src/dedup.ts', '功能分支内容');
  advance(root, 'src/dedup.ts', '主干内容');
  assert.throws(() => git(root, ['merge', '--no-ff', '--no-edit', 'main']));
  assert.ok(git(root, ['ls-files', '-u']).includes('src/dedup.ts'));
  const last = commit(root, 'src/dedup.ts', '手工解决后的内容');
  refused(chain(root, from, last, true), last, /冲突|合并树/);
});

test('B5：无冲突合并夹带额外文件时拒绝沿用', () => {
  const { root, head } = ciPrRepo();
  advance(root);
  git(root, ['merge', '--no-ff', '--no-commit', 'main']);
  const last = commit(root, 'docs/extra.md', '夹带文档也会改变合并树');
  refused(chain(root, head, last, true), last, /树|夹带/);
});

test('B5：第二父提交尚未进入基准分支', () => {
  const { root, head } = ciPrRepo();
  git(root, ['switch', '-c', 'other', 'main']);
  commit(root, 'other.txt', '另一个分支');
  git(root, ['switch', 'feat']);
  git(root, ['merge', '--no-ff', '--no-edit', 'other']);
  const last = tip(root);
  refused(chain(root, head, last, true), last, /第二父|基准|主干/);
});

test('B5：三个父提交的合并不算干净合入', () => {
  const { root, head } = ciPrRepo();
  const base = advance(root);
  const ancestor = tip(root, 'main^');
  const tree = tip(root, 'HEAD^{tree}');
  const octopus = git(root, ['commit-tree', tree, '-p', head, '-p', base, '-p', ancestor, '-m', '三个父提交']).trim();
  assert.equal(git(root, ['show', '-s', '--format=%P', octopus]).trim().split(' ').length, 3);
  assert.equal(lib.cleanMainMerge(root, octopus, base).clean, false);
  refused(chain(root, head, octopus, true), octopus, /父|合并|合入/);
});

test('B5：合并入口对夹带改动的双审记录报过期并列出出错提交', async () => {
  const { root, head } = ciPrRepo();
  for (const kind of ['code', 'consistency']) await register(root, head, kind);
  advance(root);
  git(root, ['merge', '--no-ff', '--no-commit', 'main']);
  const last = commit(root, 'extra.txt', '夹带改动');
  const r = merge(root, last);
  assert.equal(r.ok, false);
  for (const kind of [/代码复审/, /一致性审/]) {
    const problem = r.problems.find((s) => kind.test(s) && s.includes('过期'));
    assert.ok(problem, r.problems.join('\n'));
    assert.match(problem, /沿用失败/);
    assert.match(problem, /夹带|合并树|merge-tree/);
    assert.ok(problem.includes(last.slice(0, 12)), problem);
  }
});

test('B5：链中普通代码提交使整条链失效并指向最早的坏提交', () => {
  const { root, head } = ciPrRepo();
  const bad = commit(root, 'src/a.ts', 'export const a = 1;');
  commit(root, 'src/b.ts', 'export const b = 2;');
  advance(root);
  refused(chain(root, head, mergeMain(root), true), bad, /代码|文档|合入|合并/);
});

test('B5：被审提交只在第二父链上时拒绝沿用', () => {
  const { root } = ciPrRepo();
  const from = advance(root);
  const last = mergeMain(root);
  const r = chain(root, from, last, true);
  assert.equal(r.ok, false);
  assert.match(r.why, /第一父/);
});

test('B5：本地缺提交时提示先 git fetch', () => {
  const { root, head } = ciPrRepo();
  const missing = 'f'.repeat(40);
  refused(chain(root, head, missing, true), missing, /git fetch/);
});

function chainWithOldGit(root, head, last) {
  // 单独进程从第一次查询起就是 2.37，避免复用别的用例已探测的 Git 能力。
  const script = [
    'import cp from "node:child_process";',
    'import { syncBuiltinESMExports } from "node:module";',
    'const real = cp.spawnSync;',
    'cp.spawnSync = (cmd, args, opts) => {',
    '  if (cmd === "git" && (args.includes("--version") || args.includes("version"))) return { status: 0, stdout: "git version 2.37.0", stderr: "" };',
    '  if (cmd === "git" && args.includes("merge-tree")) return { status: 129, stdout: "", stderr: "usage: git merge-tree <base> <one> <two>" };',
    '  return real(cmd, args, opts);',
    '};',
    'syncBuiltinESMExports();',
    'const [url, root, from, to] = process.argv.slice(1);',
    'const lib = await import(url);',
    'console.log(JSON.stringify({ supported: lib.supportsMergeTreeWrite(root), chain: lib.reuseChain(root, from, to, lib.loadConfig(root), { allowDocs: true }) }));',
  ].join('\n');
  const url = new URL('../gate/lib.mjs', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script, url, root, head, last], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout);
}

test('B5：旧 Git 缺少 write-tree 时拒绝沿用', () => {
  const { root, head } = ciPrRepo();
  advance(root);
  const last = mergeMain(root);
  const result = chainWithOldGit(root, head, last);
  assert.equal(result.supported, false);
  refused(result.chain, last, /git|版本|write-tree/i);
});

test('C-M6：旧 Git 可沿用纯文档链，遇合并才拒绝', () => {
  const { root, head } = ciPrRepo();
  const doc = commit(root, 'docs/old.md', '文档修订');
  assert.deepEqual(chainWithOldGit(root, head, doc).chain, { ok: true, steps: [{ sha: doc, kind: 'docs' }] });
  advance(root);
  const last = mergeMain(root);
  refused(chainWithOldGit(root, head, last).chain, last, /Git 2\.38/);
});

test('C-L1：沿用日志按顺序列出各提交的依据，纯文档不引用合并树', async () => {
  const { root, head } = ciPrRepo();
  await register(root, head, 'code');
  const doc = commit(root, 'docs/note.md', '说明');
  const codeNote = (sha) => merge(root, sha).notes.find((line) => line.includes('沿用代码复审'));
  const docNote = codeNote(doc);
  const docStep = doc.slice(0, 12) + ' 只改文档';
  assert.ok(docNote.includes(docStep), docNote);
  assert.doesNotMatch(docNote, /合并树|merge-tree/);
  advance(root);
  const last = mergeMain(root);
  const mixed = codeNote(last);
  const mergeStep = last.slice(0, 12) + ' 干净合入主干（合并树等于 git merge-tree 的结果）';
  assert.ok(mixed.includes(docStep) && mixed.indexOf(mergeStep) > mixed.indexOf(docStep), mixed);
});
