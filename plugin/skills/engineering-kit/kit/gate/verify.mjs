// 推送前核对：git pre-push 钩子与 Claude 推送钩子共用。业务含义：本次改动含源文件时，必须同时满足
//   静态检查通过（测试先行、注释、断言）、测试记录通过、复审记录通过，且两份记录都对应当前代码树和当前基准提交（基线）。
//   pre-push 流程的测试记录须是全量（gate.mjs 不带 --affected；没有 mode 字段的旧记录视为全量）；代码复审记录的结论为
//   pass，或 accept（报告不通过、用户已知情并决定接受风险，输出写明“按用户决定接受风险放行”）。一致性审记录不要求。
//   全量测试交给 CI（modules.gate.fullTests 为 ci，须搭配 pr 流程）时不要求本机测试记录：静态检查、未提交改动与推送引用照常核对，全量由 CI 在最终提交上跑、merge.mjs 核对。
//   复审流程为 pr（modules.gate.reviewFlow）时不要求复审记录，测试记录接受按影响范围的（CI 会在最终提交上跑全量）：
//   复审可以与 CI 并行开始；CI 全部通过后才针对 PR 最终提交登记、合并，由 merge.mjs 核对。
// 闸门范围的口径见 lib.mjs 的 gateScope：本次改动中去掉文档的部分，判定文档用基准提交上配置的 reviewIgnore，
//   项目配置、豁免表和 scripts/engineering/** 永远在范围内；基准分支设置取默认主干上的配置（lib.mjs 的 loadConfig），
//   判定策略（reviewIgnore、reviewFlow 等）取基准提交上的配置，工作区写的值与生效值不同时给提示行。只改文档的推送直接放行。
// 范围内有未提交改动、基准分支解析不了时拒绝。失败时列出阻塞原因，退出码 1。
// git pre-push 钩子带 --pre-push 调用：另从 stdin 读取实际要推送的引用，分支推送的提交必须是当前 HEAD
//   （闸门核对的就是它）或已在基准分支里。受保护的基准分支禁止更新和删除，纯删除非分支引用直接放行。
// 用法：node scripts/engineering/gate/verify.mjs
//       node scripts/engineering/gate/verify.mjs --pre-push <远端名> <远端地址>   （由 pre-push 钩子调用，stdin 为推送的引用）
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { baseProtected } from './config.mjs';
import { checkAssertions } from './check-assertions.mjs';
import { checkComments } from './check-comments.mjs';
import { checkTestFirst } from './check-test-first.mjs';
import {
  EMPTY_TREE,
  assertPolicy,
  gateScope,
  git,
  isIgnoredDoc,
  isMain,
  newFiles,
  isSourceFile,
  loadConfig,
  loadExempt,
  allowedTopDirs,
  readRecord,
  repoRoot,
  resolveBase,
  splitRemoteRef,
  treeHash,
  uncommittedInScope,
} from './lib.mjs';

/**
 * 新文件的位置检查：文档只能落在阶段目录、记录目录、索引或模板目录；新的顶层目录须在白名单内（以点开头的工具目录不查）。
 * 新文件包括改名而来的新路径（见 lib.mjs 的 newFiles）。不在允许位置、又没有豁免理由（exempt.newFiles）的新文件，推送时拦截。
 */
export function newFileProblems(root, config, exempt) {
  const out = [];
  const allowedDoc = (rel) =>
    rel === 'docs/README.md' ||
    rel.startsWith('docs/_templates/') ||
    config.layout.stages.some((s) => rel.startsWith(`docs/${s}/`)) ||
    config.hygiene.recordDirs.some((d) => rel.startsWith(`${d}/`));
  const allowedTop = allowedTopDirs(config.layout);
  const ex = exempt.newFiles || {};
  for (const f of newFiles(root, config.base)) {
    if (ex[f]) continue;
    if (f.startsWith('docs/') && !allowedDoc(f)) {
      out.push(`新文件不在允许的文档位置，且无理由：${f}（请放入阶段目录或记录目录，或在豁免表 newFiles 中写明理由）`);
    }
    const top = f.includes('/') ? f.split('/')[0] : null;
    if (top && !top.startsWith('.') && !allowedTop.has(top)) {
      out.push(`新文件所在顶层目录不在白名单：${f}（允许：${[...allowedTop].join('、')}）`);
    }
  }
  return out;
}

/**
 * 核对推送条件（工作区与记录）。返回 { ok, problems, note }。记录的基线（base）与当前基准提交不同、或旧记录没有基线时都不认。
 * 工作区配置的 base 或判定策略字段与生效值不同时，note 里多提示行（不算错误）。config 可由调用方传入（只读一次）。
 */
export function verify({ root, config = loadConfig(root) }) {
  const res = verifyWith(root, config);
  return { ...res, note: [...config.notes, res.note].filter(Boolean).join('\n') };
}

/** verify 的核对本身（配置由调用方读取）。 */
function verifyWith(root, config) {
  assertPolicy(config); // mode 也是判定策略：取不到基准提交上的值时不按工作区写的 lite 放行
  if (config.mode === 'lite') {
    return { ok: true, problems: [], note: '轻量模式（mode=lite）：开发期功能分支允许自由推送，请在合并前确保测试与复审通过' };
  }
  const exempt = loadExempt(root);
  const { baseRev, changed, scope, reviewIgnore } = gateScope(root, config);
  const sources = changed.filter((f) => isSourceFile(f, config) && !isIgnoredDoc(f, reviewIgnore));
  const newProblems = newFileProblems(root, config, exempt);
  // 范围 = 本次所有非文档的改动（源文件、闸门脚本、配置等）。只有文档类改动才可以不要记录。
  if (scope.length === 0) {
    return { ok: newProblems.length === 0, problems: newProblems, note: '本次只有文档类改动（reviewIgnore 之内），无需闸门记录' };
  }

  const problems = [
    ...newProblems,
    ...checkTestFirst({ root, changed, config, exempt: exempt.testFirst }).map((p) => p.message),
    ...checkComments({ root, files: sources, config, exempt: exempt.comments }).map((p) => p.message),
    ...checkAssertions({ root, changed, config: { ...config, reviewIgnore }, exempt: exempt.assertions }).problems.map((p) => p.message),
  ];
  // 推送的是提交；闸门核对的是工作区。范围内有未提交的改动时两者不是同一份代码，必须先提交再核对。
  const uncommitted = uncommittedInScope(root, scope); // git 失败时抛错，不放行
  if (uncommitted.length > 0) problems.push(`范围内有未提交的改动，推送的不是已闸门的代码，请先提交（或撤销）：\n  ${uncommitted.join('\n  ')}`);
  const hash = treeHash(root, scope);

  const tests = readRecord(root, 'tests.json');
  if (config.fullTests === 'ci') {
    // 全量测试交给 CI（fullTests=ci，须搭配 pr 流程）：不要求本机测试记录；静态检查、未提交改动照常核对，CI 由 merge.mjs 合并前核对
  } else if (!tests) problems.push('没有测试记录：先运行 node scripts/engineering/gate/gate.mjs');
  else if (!tests.passed) problems.push('最近一次测试未通过（或运行期间代码变化）');
  else if (tests.base !== baseRev) problems.push('测试记录的基线已变化（基准提交与跑闸门时不同，例如合入了新主干），请重跑闸门');
  else if (tests.treeHash !== hash) problems.push('测试记录与当前代码不一致（代码已变化），请重跑闸门');
  else if (config.reviewFlow !== 'pr' && tests.mode === 'affected') problems.push('测试记录是按影响范围跑的（--affected）：pre-push 流程最终推送前须跑一次全量：gate.mjs');

  if (config.reviewFlow === 'pr') return { ok: problems.length === 0, problems, note: '' };
  const review = readRecord(root, 'review.json');
  let note = '';
  if (!review) problems.push('没有复审记录：复审通过后运行 review.mjs pass --reviewer ... --report ...');
  else if (review.verdict !== 'pass' && review.verdict !== 'accept') problems.push('最近一次复审结论不是通过');
  else if (review.base !== baseRev) problems.push('复审记录的基线已变化（基准提交与复审时不同），请重跑闸门并重新复审');
  else if (review.treeHash !== hash) problems.push('复审记录与当前代码不一致（复审之后代码变了），需重跑闸门并重新复审');
  else if (review.verdict === 'accept') note = `代码复审结论为不通过，按用户决定接受风险放行（用户决定：${review.userDecision}）`;

  return { ok: problems.length === 0, problems, note };
}

/** 全零的对象名：pre-push 的 stdin 里表示“删除”（本地一侧）或“远端还没有”（远端一侧）。 */
const ZERO_SHA = /^0+$/;

/**
 * 解析 pre-push 钩子的 stdin：每行 `<本地 ref> <本地 sha> <远端 ref> <远端 sha>`。
 * 返回 [{ localRef, localSha, remoteRef, remoteSha }]；空行和格式不对的行跳过（兼容 CRLF）。
 */
export function parsePushUpdates(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length !== 4) continue;
    const [localRef, localSha, remoteRef, remoteSha] = parts;
    out.push({ localRef, localSha, remoteRef, remoteSha });
  }
  return out;
}

/** 推送是否只删除远端引用（本地一侧全是零）：什么提交都不上传。 */
export function onlyDeletes(updates) {
  return updates.length > 0 && updates.every((u) => ZERO_SHA.test(u.localSha));
}

/** 把本地或远端跟踪分支换算成推送目标。空树和非分支基准没有对应目标；解析出错时拒绝放行。 */
function basePushRef(root, base) {
  if (base === EMPTY_TREE) return null;
  const result = git(root, ['rev-parse', '--symbolic-full-name', '--verify', base]);
  if (!result.ok || result.err.trim()) throw new Error(`无法确定基准分支 ${base} 的推送目标：${result.err.trim()}`);
  let full = result.out.trim();
  if (full.startsWith('refs/heads/')) return full;
  if (full.startsWith('refs/remotes/')) {
    for (let i = 0; i < 5; i++) {
      const sym = spawnSync('git', ['-c', 'core.quotepath=off', 'symbolic-ref', '--quiet', full], { cwd: root, encoding: 'utf8' });
      // --quiet 下退出码 1 且无错误输出表示不是符号引用，也可能是引用刚被并发删除：再核实引用仍在，否则拒绝放行。
      if (!sym.error && sym.status === 1 && !(sym.stderr || '').trim()) {
        const exists = spawnSync('git', ['-c', 'core.quotepath=off', 'rev-parse', '--verify', '--quiet', full], { cwd: root, encoding: 'utf8' });
        if (exists.error || exists.status !== 0 || (exists.stderr || '').trim()) {
          const detail = exists.error?.message || (exists.stderr || '').trim() || `引用 ${full} 在两次查询之间消失或已不可读`;
          throw new Error(`无法确定基准分支 ${base} 的推送目标：${detail}`);
        }
        return 'refs/heads/' + splitRemoteRef(root, full).branch;
      }
      if (sym.error || sym.status !== 0 || (sym.stderr || '').trim()) {
        const detail = sym.error?.message || (sym.stderr || '').trim() || `git 未正常退出（退出码 ${sym.status}）`;
        throw new Error(`无法确定基准分支 ${base} 的推送目标：${detail}`);
      }
      full = (sym.stdout || '').trim();
    }
    throw new Error(`无法确定基准分支 ${base} 的推送目标：符号引用嵌套过深`);
  }
  return null;
}

/**
 * 推送引用核对：闸门核对的是当前检出的 HEAD，所以分支推送（远端 ref 为 refs/heads/*、且不是删除）
 * 推上去的提交必须等于当前 HEAD，或者已经包含在基准分支里。基准分支启用保护时，任何针对它的更新或删除都拦截。
 * 返回问题列表（空数组表示通过）；需要基准分支时解析不了会抛错（失败不放行）。
 */
export function pushRefProblems(root, config, updates) {
  const branches = updates.filter((u) => u.remoteRef.startsWith('refs/heads/'));
  if (!branches.length) return [];
  assertPolicy(config);
  const head = git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const headSha = head.ok ? head.out.trim() : null;
  const protectedRef = baseProtected(config) ? basePushRef(root, resolveBase(root, config.base)) : null;
  let baseTip; // 只在需要核对祖先关系时解析
  const problems = [];
  for (const u of branches) {
    if (u.remoteRef === protectedRef) {
      const cause = config.protectBase === true ? 'protectBase 已开启' : config.mode === 'lite' ? '轻量模式默认保护基准分支' : '复审流程为 pr';
      const entry = config.mode === 'lite' ? 'PR 与 CI 通过后合并' : config.reviewFlow === 'pr' ? 'merge.mjs 合并入口' : '项目约定的合并入口';
      problems.push(`不允许直接推送基准分支 ${protectedRef.slice('refs/heads/'.length)}（${cause}）：走功能分支 → PR → ${entry}；确要例外，先经 PR 在主干上把 modules.gate.protectBase 改为 false`);
      continue;
    }
    if (ZERO_SHA.test(u.localSha)) continue;
    if (u.localSha === headSha) continue;
    if (baseTip === undefined) {
      const b = resolveBase(root, config.base);
      baseTip = b === EMPTY_TREE ? null : b;
    }
    if (baseTip && git(root, ['merge-base', '--is-ancestor', u.localSha, baseTip]).ok) continue;
    problems.push(
      `推送的提交 ${u.localSha.slice(0, 12)}（${u.localRef} → ${u.remoteRef}）不是当前检出的提交，也不在基准分支 ${baseTip || '（无）'} 里：` +
        `闸门只核对当前检出的 HEAD（${headSha ? headSha.slice(0, 12) : '尚无提交'}），请切到要推送的分支（或到检出该分支的工作树里）跑闸门、复审后再推送`,
    );
  }
  return problems;
}

/**
 * pre-push 钩子先核对引用保护。纯删除不上传提交，其余推送继续做工作区核对（verify）。
 * stdin 是 git 传给钩子的推送引用文本。返回 { ok, problems, note }。
 */
export function verifyPush({ root, stdin }) {
  const updates = parsePushUpdates(stdin);
  if (onlyDeletes(updates)) {
    const problems = updates.some((u) => u.remoteRef.startsWith('refs/heads/'))
      ? pushRefProblems(root, loadConfig(root), updates) : [];
    return { ok: !problems.length, problems, note: '只删除远端引用，不上传提交，无需核对工作区' };
  }
  const config = loadConfig(root);
  const refProblems = pushRefProblems(root, config, updates);
  const res = verify({ root, config });
  const problems = [...refProblems, ...res.problems];
  return { ok: problems.length === 0, problems, note: res.note };
}

if (isMain(import.meta.url)) {
  try {
    const root = repoRoot();
    const res = process.argv.includes('--pre-push') ? verifyPush({ root, stdin: fs.readFileSync(0, 'utf8') }) : verify({ root });
    if (res.note) console.log(res.note);
    if (res.ok) {
      console.log('推送闸门：通过');
      process.exit(0);
    }
    console.error('推送闸门未通过，阻塞原因：');
    for (const p of res.problems) console.error(`  - ${p}`);
    process.exit(1);
  } catch (e) {
    console.error(`推送闸门出错：${e.message}`);
    process.exit(1);
  }
}
