// 合并入口（复审流程为 pr 的项目）：PR 只经这里合并。业务含义：合并时要能证明 CI 已对 PR 的最终提交全部通过，
// 且代码复审和一致性审覆盖这个最终提交。依次核对：PR 打开；CI 在最终提交上全部通过（必需检查须为成功，
// 跳过、中性只放行非必需检查，判定见 lib.mjs 的 ciStatus；输出把通过项与被放行的跳过项分开列出）；代码复审有 pass 记录；
// 一致性审有 pass 或延期（defer）记录；两份记录针对最终提交或满足沿用条件。两种审查的 accept（报告不通过、用户已知情并决定接受风险）
// 同样放行，输出写明“按用户决定接受风险放行”。旧记录只在第一父链上逐步核对后沿用：三种记录都认干净合入主干；
// 代码复审与收口还允许纯文档提交。无法验证时按过期处理。改名按旧路径删除加新路径新增计。
// 只改文档的 PR 只免双审记录，仍须核对实时目标分支、打开状态与 CI。基准分支解析失败直接报错。
// 分类时本地缺最终提交、算不出共同提交或差异为空，按含代码处理。只改文档要求基准提交到最终提交的全部文件在 reviewIgnore 之内。
// 与闸门同一口径：reviewFlow、reviewIgnore 等判定策略取基准提交上的配置，项目配置、豁免表、scripts/engineering/** 和风险登记文件永远不算文档。
// 开启轮次收口时，普通双审未通过则在同一把 PR 锁内重新核对已登记的收口及当前提交。全部满足才执行
// gh pr merge --match-head-commit（核对之后再有人推送，GitHub 会拒绝合并），默认 squash 并请求删除远端分支。
// 合并命令返回后核对状态、最终提交与目标分支。确认本次合并退出 0；命令成功且同一提交和目标分支仍为 OPEN 时退出 2（已受理、待合并，请保留分支）；失败或无法确认退出 1。
// --wait-ci 在 PR 锁外等 CI；--update 核对抓取的仓库和目标分支、绑定预期头更新，按每轮抓取的主干策略等 CI，
// 队列只显示已识别的 GitHub 仓库名，地址无法解析时记录未核验的原因。队列最多三轮；最终在 PR 锁内复核队列已确认的目标分支与提交。
// lite 模式（modules.gate.mode 为 lite）同样只经这里合并：CI、打开状态、目标分支与最终提交的核对不变，免双审记录与收口；
// 改动碰到敏感文件（LITE_REVIEW_GLOBS）或非文档改动超过 LITE_MAX_FILES 个文件、LITE_MAX_LINES 行时，须带 --review "<复审者>：通过"，
// 合并前把结论写成 PR 评论留痕（不覆盖合并提交正文）；算不出改动范围时按需要复审处理。
// 用法：node scripts/engineering/gate/merge.mjs <PR> [--method squash|merge|rebase] [--wait-ci[=分钟]] [--update] [--review "<复审者>：通过" --review-commit <被审提交完整提交号>]
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { checkPrClosure, readLog } from './review.mjs';
import { ALWAYS_IN_SCOPE, assertPolicy, CI_POLL_MS, CI_WAIT_DEFAULT_MINUTES, configAtRev, defaultGh, DEPENDENCY_FILES, diffNames, draftHint, forkPoint, git, isIgnoredDoc, isMain, loadConfig, matchesAny, monotonicMs, parseWaitCi, prLogFile, prNumber, prRecordFile, readPr, repoRoot, resolveBase, reuseChain, runGh, sleepMs, splitRemoteRef, waitForCi, withLock, withPrLock } from './lib.mjs';

/** 允许的合并方式（对应 gh pr merge 的 --squash、--merge、--rebase）。 */
const METHODS = ['squash', 'merge', 'rebase'];

/**
 * 含代码的 PR 合并前要求的审查：代码复审必需；一致性审可以是 pass，也可以是写明理由的延期。两种都认 accept（用户接受风险）。
 * docsDelta 为 true 的审查（代码复审）在记录之后只改了文档时仍认。
 */
const REQUIRED = [
  { kind: 'code', name: '代码复审', accept: ['pass', 'accept'], docsDelta: true },
  { kind: 'consistency', name: '一致性审', accept: ['pass', 'defer', 'accept'], docsDelta: false },
];

/**
 * lite 模式下改了就须独立复审的文件（glob）：闸门与项目配置、CI 与宿主配置、规则文件、认证与权限、数据库迁移、密钥与凭据、
 * 计费、容器与基础设施、依赖清单。宁可多审：误判只多一次复审，漏判会让高风险改动被自行定成 L1 免审直接合并。
 */
export const LITE_REVIEW_GLOBS = [
  ...ALWAYS_IN_SCOPE, '.github/**', '.claude/**', '**/AGENTS.md', '**/CLAUDE.md',
  '**/auth/**', '**/*auth*', '**/*permission*', '**/*rbac*', '**/*acl*', '**/*session*',
  '**/migrations/**', '**/*migration*', '**/*.sql', '**/*secret*', '**/*credential*', '**/.env*',
  '**/*payment*', '**/*billing*', '**/Dockerfile', '**/docker-compose*', '**/*.tf', ...DEPENDENCY_FILES,
];
/**
 * 结构性敏感路径：即使被项目配置成文档（reviewIgnore）也按敏感文件算——规则文件改变 agent 的行为，.github/、.claude/ 下的文件改变 CI 与宿主行为。
 * 按名称关键词匹配的敏感路径（auth、session 等）只看非文档文件，免得 docs 下的说明文档频繁误触发。
 */
const STRUCTURAL_GLOBS = [...ALWAYS_IN_SCOPE, '.github/**', '.claude/**', '**/AGENTS.md', '**/CLAUDE.md'];
/** lite 模式免复审的规模上限：非文档文件数与增删行数（二进制文件不计行数）。 */
export const LITE_MAX_FILES = 8;
export const LITE_MAX_LINES = 300;

/**
 * lite 模式下这次 PR 是否须独立复审。改动范围取基准分支与最终提交的分叉点到最终提交（同 docsOnly，改名按删加计）。
 * 返回 { reasons }：为空表示可免复审；本地缺提交、基准解析不了或差异算不出时给出原因，按须复审处理（失败不放行）。
 */
export function liteReviewNeed(root, config, head) {
  const need = (why) => ({ reasons: [why] });
  if (!git(root, ['cat-file', '-e', `${head}^{commit}`]).ok) return need(`本地没有 PR 最终提交 ${String(head).slice(0, 12)}，算不出改动范围（可先 git fetch）`);
  let base;
  try {
    base = resolveBase(root, config.base);
  } catch (e) {
    return need(`基准分支解析不了（${e.message}），算不出改动范围`);
  }
  const mb = forkPoint(root, base, head);
  if (!mb) return need(`算不出基准分支 ${base} 与最终提交的共同提交`);
  const r = git(root, ['diff', '--no-renames', '--numstat', '-z', mb, head]);
  if (!r.ok) return need('算不出改动差异：' + r.err.trim());
  const rows = r.out.split('\0').filter(Boolean).map((rec) => {
    const [add, del, ...rest] = rec.split('\t');
    return { file: rest.join('\t').replace(/\\/g, '/'), lines: (Number(add) || 0) + (Number(del) || 0) };
  });
  const code = rows.filter((x) => !isIgnoredDoc(x.file, config.reviewIgnore, config.riskRegister));
  const sensitive = rows.filter((x) => matchesAny(x.file, LITE_REVIEW_GLOBS) && (code.includes(x) || matchesAny(x.file, STRUCTURAL_GLOBS))).map((x) => x.file);
  const lines = code.reduce((sum, x) => sum + x.lines, 0);
  const reasons = [];
  if (sensitive.length) reasons.push(`碰到敏感文件：${sensitive.slice(0, 5).join('、')}${sensitive.length > 5 ? ` 等 ${sensitive.length} 个` : ''}`);
  if (code.length > LITE_MAX_FILES) reasons.push(`改了 ${code.length} 个非文档文件（免复审上限 ${LITE_MAX_FILES}）`);
  if (lines > LITE_MAX_LINES) reasons.push(`非文档改动 ${lines} 行（免复审上限 ${LITE_MAX_LINES}）`);
  return { reasons };
}

/**
 * 复审结论的格式：“<复审者>：通过”（或 pass）。状态只认这一个词，不从自由文本里推断：
 * 待定、未完成、不通过，或在“通过”后面再加说明的一律拒绝（说明写在复审报告里，不写进状态）。不合格时抛错。
 */
export function checkReview(text) {
  const raw = String(text ?? '').trim();
  if (/[\r\n]/.test(raw)) throw new Error('--review 须是单行：复审者和状态写在一行里');
  // 状态从末尾取：复审者名可带命名空间冒号（如 product-dev:code-reviewer、external:codex）
  const m = /^(.*\S)\s*[：:]\s*([^：:]+)$/.exec(raw);
  if (!m || !m[1].trim()) throw new Error('--review 须写成 "<复审者>：通过"，例如 --review "codex：通过"');
  const verdict = m[2].trim();
  if (!/^(通过|pass)$/i.test(verdict)) throw new Error(`--review 的状态只能是“通过”（当前“${verdict}”）：复审未通过或未完成的，修完高、中级问题并重新复审后再合并；说明写在复审报告里`);
  return String(text).trim();
}

/** 被审提交须是完整提交号（40 或 64 位十六进制）：分支名、HEAD、短号会随时间指向别的提交，不认。 */
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * 复审参数的共同校验（命令行解析、mergePr、排队入口在取锁和更新远端之前都调用）：两项要么都给要么都不给，
 * 结论格式合格，被审提交是完整提交号。返回规范化后的 { review, reviewCommit }。
 */
export function checkReviewArgs({ review, reviewCommit }) {
  if ((review === undefined) !== (reviewCommit === undefined)) throw new Error('--review 与 --review-commit 须一起给：结论要绑定被审提交');
  if (review === undefined) return {};
  if (!FULL_SHA.test(String(reviewCommit).trim().toLowerCase())) throw new Error(`--review-commit 须是被审提交的完整提交号（当前“${reviewCommit}”）：分支名、HEAD、短号会变，不认`);
  return { review: checkReview(review), reviewCommit: String(reviewCommit).trim().toLowerCase() };
}

/**
 * 复审结论绑定被审提交：被审提交就是最终提交，或二者之间只有可沿用的提交（只改文档、干净合入主干，判定同 reuseChain）。
 * 返回 { sha, note } 或 { problem }；没给被审提交、本地解析不了或之间有代码改动时给出问题，不放行。
 */
function bindReview(root, config, reviewCommit, head) {
  if (!reviewCommit) return { problem: '复审结论须带 --review-commit <被审提交完整提交号>：结论要绑定复审时看到的提交，之后再有代码改动须重新复审' };
  if (!FULL_SHA.test(reviewCommit)) return { problem: `--review-commit 须是完整提交号（当前“${reviewCommit}”）` };
  const r = git(root, ['rev-parse', '--verify', '--quiet', `${reviewCommit}^{commit}`]);
  if (!r.ok || r.out.trim() !== reviewCommit) return { problem: `本地找不到被审提交 ${reviewCommit}（可先 git fetch）` };
  const sha = r.out.trim();
  if (sha === head) return { sha, note: null };
  const chain = reuseChain(root, sha, head, config, { allowDocs: true });
  if (!chain.ok) return { problem: `复审结论针对提交 ${sha.slice(0, 12)}，PR 最终提交是 ${String(head).slice(0, 12)}，之间有代码改动，需对新提交重新复审（${chain.why}）` };
  // reuseChain 按项目的 reviewIgnore 认文档；lite 的结构性敏感路径即使被配置成文档也要复审，沿用时同一口径
  // --no-renames：改名按删除加新增列出两端路径，移出敏感目录的原路径也能看到
  const later = git(root, ['log', '--first-parent', '--no-merges', '--no-renames', '--format=', '--name-only', '-z', `${sha}..${head}`]);
  if (!later.ok) return { problem: `读不出 ${sha.slice(0, 12)}..${String(head).slice(0, 12)} 的改动文件，按须重新复审处理` };
  const touched = [...new Set(later.out.split('\0').map((f) => f.trim()).filter((f) => f && matchesAny(f, STRUCTURAL_GLOBS)))];
  if (touched.length) return { problem: `复审之后又改了敏感文件（${touched.join('、')}），需对新提交重新复审` };
  return { sha, note: reuseNote('复审', sha, head, chain.steps) };
}

/** 已验证的沿用链按提交类别计数，写明两端和判据。 */
function reuseNote(name, from, to, steps) {
  const docs = steps.filter((step) => step.kind === 'docs').length;
  const details = steps.map(({ sha, kind }) => sha.slice(0, 12) + (kind === 'docs'
    ? ' 只改文档' : ' 干净合入主干（合并树等于 git merge-tree 的结果）'));
  return `沿用${name}记录：记录针对提交 ${from.slice(0, 12)}，到最终提交 ${to.slice(0, 12)} 之间 ${steps.length} 个提交（干净合入主干 ${steps.length - docs} 个${docs ? '、只改文档 ' + docs + ' 个' : ''}）。${details.join('、')}`;
}

/**
 * PR 是否只改文档（全部文件都是文档，判定同闸门的 isIgnoredDoc）：按分档表这类 PR 不做代码复审、一致性审并入巡检。
 * 文件列表取本地的 diffNames(<基准提交>, <PR 最终提交>)，基准提交是配置的基准分支与最终提交的 merge-base；
 * 不用 gh 返回的文件列表：改名时它可能只给新路径（代码 git mv 进 docs/ 就像只改文档），且最多 100 个。
 * reviewIgnore 是基准提交上的配置版本（loadConfig 得出的生效值），PR 分支自己改的 reviewIgnore 不算数；
 * 含项目配置、豁免表或 scripts/engineering/** 的 PR 不算只改文档。
 * 保守处理：本地没有最终提交、基准解析不了、算不出共同提交、差异算不出或为空时，都不算只改文档（要求审查记录）。
 * 返回 { docs, why }：前三种（本地缺提交或基准，git fetch 后可能就算得出）why 写明原因，合并入口放进 notes 并提示先 git fetch；
 * 差异算不出或为空时 why 为 null，不给提示。why 只是说明，不改变判定。
 */
function docsOnly(root, config, head) {
  const fetchHint = '：按含代码的 PR 处理（要求审查记录）；PR 若确实只改文档，先 git fetch 再运行合并入口';
  if (!git(root, ['cat-file', '-e', `${head}^{commit}`]).ok) return { docs: false, why: `本地没有 PR 最终提交 ${String(head).slice(0, 12)}，判断不了是否只改文档${fetchHint}` };
  let base;
  try {
    base = resolveBase(root, config.base);
  } catch (e) {
    return { docs: false, why: `基准分支解析不了（${e.message}），判断不了是否只改文档${fetchHint}` };
  }
  const mb = forkPoint(root, base, head);
  if (!mb) return { docs: false, why: `本地算不出基准分支 ${base} 与最终提交的共同提交，判断不了是否只改文档${fetchHint}` };
  const r = diffNames(root, [mb, head]);
  return { docs: r.ok && r.files.length > 0 && r.files.every((f) => isIgnoredDoc(f, config.reviewIgnore, config.riskRegister)), why: null };
}

/** 读取一条 PR 审查记录；不存在或损坏返回 null（视为未登记）。 */
function readPrRecord(root, pr, kind) {
  try {
    return JSON.parse(fs.readFileSync(prRecordFile(root, pr, kind), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 核对并合并 PR。返回 { ok, problems, notes, head, ci, pending? }：ok 为 true 表示已确认合并的头与目标分支，pending 为 true 表示已受理、待合并；notes 是放行时要写明的说明
 * （按用户决定接受风险放行、沿用只改文档之前的代码复审记录、本地判断不了是否只改文档的原因）；
 * ci 是 ciStatus 的结果，其中 passed（成功的检查）与 skipped（被放行的跳过或中性的非必需检查）由命令行分开报告。
 * expectBaseRef 是队列核对的目标分支，与 expectHead 一起在 PR 锁内复核。请求前的参数、配置或查询异常抛错。请求本身报错时仍重读 PR；重读失败或仍未合并时抛原错误。
 * 请求成功后无法确认状态，或已合并但身份不符时返回 problems；错误退出但已确认本次合并时返回 ok 并在 notes 提示手动清理。
 */
export function mergePr({ root, pr, method = 'squash', gh = defaultGh, expectHead, baseTip, expectBaseRef, review, reviewCommit }) {
  try {
    ({ review, reviewCommit } = checkReviewArgs({ review, reviewCommit }));
  } catch (error) {
    return { ok: false, problems: [error.message + '；之后再有代码改动的须重新复审'], notes: [] };
  }
  // 排队后 PR 已包含刚抓取的主干，分叉点就是 baseTip；本地工作树的分叉点可能仍停在更新前。
  const config = (baseTip && configAtRev(root, baseTip)) || loadConfig(root);
  assertPolicy(config); // mode、reviewFlow、reviewIgnore 取基准提交上的配置，取不到时不按工作区的值放行
  assertMergeEntry(config);
  if (!METHODS.includes(method)) throw new Error(`合并方式只能是 ${METHODS.join('、')}（当前 ${method}）`);
  const no = prNumber(pr);
  return withPrLock(root, no, () => mergeLocked(root, no, gh, baseTip ? { ...config, base: baseTip } : config, method, expectHead, expectBaseRef, review, reviewCommit));
}

/** 合并入口只服务 pr 流程或 lite 模式；strict 的 pre-push 流程按项目约定的入口合并。 */
function assertMergeEntry(config) {
  if (config.reviewFlow !== 'pr' && config.mode !== 'lite') {
    throw new Error('本项目未启用 pr 流程（engineering.config.json 的 modules.gate.reviewFlow 不是 pr，也不是 lite 模式），合并入口不可用；按项目约定合并');
  }
}

/** 锁内读取并核对同一 PR 的最新登记，合并仍绑定核对过的提交。 */
function mergeLocked(root, no, gh, config, method, expectHead, expectBaseRef, review, reviewCommit) {
  const lite = config.mode === 'lite';
  let reviewLine = null; // lite 下绑定了被审提交的复审结论，合并前写成 PR 评论留痕
  const st = readPr(root, no, gh, config.requiredChecks);
  const target = expectBaseRef ?? fetchTarget(root, config).branch;
  if (st.baseRef !== target) {
    return { ok: false, problems: [`PR 的目标分支已变为 ${st.baseRef ?? '（未知）'}，与${expectBaseRef === undefined ? '配置的基准分支' : '队列核对的'} ${target} 不一致`], head: st.head, ci: st.ci, notes: [] };
  }
  if (expectHead && st.head !== expectHead) {
    return { ok: false, problems: [`最终提交已变化：等待的提交 ${expectHead.slice(0, 12)}，当前提交 ${st.head.slice(0, 12)}`], head: st.head, ci: st.ci, notes: [] };
  }
  const history = readLog(prLogFile(root, no)); // 坏行按行号报错，不当作没有历史
  const short = (sha) => String(sha).slice(0, 12);
  const problems = [];
  const notes = [];
  if (st.state !== 'OPEN') problems.push(`PR #${no} 不是打开状态（${st.state}）`);
  if (st.draft) problems.push(draftHint(no));
  else for (const p of st.ciProblems) problems.push(`${p}（最终提交 ${short(st.head)}）`);
  const scope = lite ? { docs: false, why: null } : docsOnly(root, config, st.head);
  if (scope.why) notes.push(scope.why);
  if (lite) {
    const { reasons } = liteReviewNeed(root, config, st.head);
    if (reasons.length && !review) problems.push(`轻量模式下本次改动须先独立复审，再带 --review "<复审者>：通过" --review-commit <被审提交完整提交号> 合并：${reasons.join('；')}`);
    if (review) {
      const bound = bindReview(root, config, reviewCommit, st.head);
      if (bound.problem) problems.push(bound.problem);
      else {
        reviewLine = `独立复审：${review}（被审提交 ${bound.sha}）`;
        notes.push(reviewLine);
        if (bound.note) notes.push(bound.note);
      }
    }
  }
  for (const r of lite || scope.docs ? [] : REQUIRED) {
    const rec = readPrRecord(root, no, r.kind);
    const last = history.findLast((e) => e.kind === r.kind);
    if (!rec) problems.push(`缺少${r.name}记录：先运行 review.mjs … --pr ${no} --kind ${r.kind}`);
    else if (!last || last.at !== rec.at || last.verdict !== rec.verdict || last.headSha !== rec.headSha) problems.push(`${r.name}的最新记录与登记历史的最后一条不一致（可能是上次登记写到一半失败），对最终提交重新登记后再合并`);
    else if (!r.accept.includes(rec.verdict)) problems.push(`${r.name}结论是 ${rec.verdict}，不是 ${r.accept.join(' 或 ')}`);
    else if (rec.verdict !== 'defer' && rec.coverage !== 'full') {
      problems.push(`${r.name}记录只覆盖部分差异（被审范围 ${short(rec.reviewedBase)}..${short(rec.headSha)}），需对完整范围重新复审并登记`);
    } else {
      if (rec.headSha !== st.head) {
        const chain = reuseChain(root, rec.headSha, st.head, config, { allowDocs: r.docsDelta });
        if (!chain.ok) {
          problems.push(`${r.name}记录已过期：记录针对提交 ${short(rec.headSha)}，PR 当前最终提交是 ${short(st.head)}，需对新提交重新审查并登记（沿用失败：${chain.why}）`);
          continue;
        }
        notes.push(reuseNote(r.name, rec.headSha, st.head, chain.steps));
      }
      if (rec.verdict === 'accept') notes.push(`${r.name}结论为不通过，按用户决定接受风险放行（用户决定：${rec.userDecision}）`);
    }
  }
  if (!lite && problems.length && config.roundClosure === 'fix-and-record' && fs.existsSync(prRecordFile(root, no, 'close'))) {
    const closeRecord = readPrRecord(root, no, 'close');
    const from = closeRecord?.headSha;
    const chain = reuseChain(root, from, st.head, config, { allowDocs: true });
    const checked = checkPrClosure(root, no, config, st, { closeRecord, docsSinceClose: chain.ok });
    if (!chain.ok) checked.problems.push('收口记录沿用失败：' + chain.why);
    if (checked.problems.length) problems.push(...checked.problems.map((p) => '收口核对：' + p));
    else {
      problems.length = 0;
      if (chain.steps.length) notes.push(reuseNote('收口', from, st.head, chain.steps));
      notes.push('按收口放行（第 ' + checked.round + ' 轮只剩中级，已修、未再复审，风险登记 ' + config.riskRegister + ' 共 ' + checked.entries + ' 条）');
    }
  }
  if (problems.length > 0) return { ok: false, problems, notes, head: st.head, ci: st.ci };
  // 复审结论写成 PR 评论：不覆盖仓库默认的合并提交正文，三种合并方式都能留痕；写不进去就不合并
  if (reviewLine) {
    try {
      runGh(gh, ['pr', 'comment', no, '--body', reviewLine], root);
    } catch (error) {
      return { ok: false, problems: ['复审结论写不进 PR 评论，未合并：' + error.message], notes, head: st.head, ci: st.ci };
    }
  }
  let requestError;
  try {
    runGh(gh, ['pr', 'merge', no, `--${method}`, '--match-head-commit', st.head, '--delete-branch'], root);
  } catch (error) {
    requestError = error;
  }
  const result = { ok: false, problems: [], notes, head: st.head, ci: st.ci };
  let confirmation;
  try {
    confirmation = JSON.parse(runGh(gh, ['pr', 'view', no, '--json', 'state,headRefOid,baseRefName'], root));
  } catch (error) {
    if (requestError) throw requestError;
    return { ...result, problems: ['合并请求已提交，读取 PR 状态失败：' + error.message] };
  }
  const sameIdentity = confirmation?.headRefOid === st.head && confirmation?.baseRefName === target;
  if (confirmation?.state === 'MERGED') {
    if (!sameIdentity) {
      return { ...result, problems: ['PR 已合并，但无法确认是本次核对的版本：最终提交或目标分支缺失或不符'] };
    }
    if (requestError) {
      const firstLine = requestError.message.split(/\r?\n/, 1)[0];
      notes.push('合并已发生，命令返回错误（多为分支清理失败）：' + firstLine + '，需手动清理分支');
    }
    return { ...result, ok: true };
  }
  if (requestError) throw requestError;
  if (confirmation?.state === 'OPEN') {
    if (sameIdentity) return { ...result, pending: true };
    return { ...result, problems: ['合并请求已提交，但 PR 的头提交或目标分支缺失或不符，请重新核对'] };
  }
  return { ...result, problems: ['合并请求已提交，无法确认已合并，PR 状态为 ' + (confirmation?.state ?? '（缺失）')] };
}

/** CI 结果的报告行：成功的检查一行（标明必需与否），被放行的跳过或中性的非必需检查另起一行，不与成功项混在一起。 */
export function ciLines(ci) {
  const out = [];
  if (!ci) return out;
  const req = ci.passed.filter((p) => p.required).map((p) => p.label ?? p.name);
  const opt = ci.passed.filter((p) => !p.required).map((p) => p.label ?? p.name);
  if (req.length) out.push(`CI 必需检查成功：${req.join('、')}`);
  if (opt.length) out.push(`CI 非必需检查成功：${opt.join('、')}`);
  if (ci.skipped.length) out.push(`CI 非必需检查跳过或中性（放行，不算通过）：${ci.skipped.map((s) => `${s.label ?? s.name}（${s.result}）`).join('、')}`);
  return out;
}

/** 解析 PR 编号、合并方式与两个等待开关；缺参、未知参数和非法分钟数均抛错。 */
export function parseMergeArgs(argv) {
  let pr;
  let method = 'squash';
  let update = false;
  let minutes;
  let review;
  let reviewCommit;
  let i = 0;
  const value = (flag) => {
    const v = argv[++i];
    if (v === undefined || v.startsWith('--') || !v.trim()) throw new Error(`${flag} 缺少取值`);
    return v.trim();
  };
  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--update') update = true;
    else if (arg === '--review') review = value('--review');
    else if (arg === '--review-commit') reviewCommit = value('--review-commit');
    else if (arg === '--method') {
      method = argv[++i];
      if (!METHODS.includes(method)) throw new Error(`合并方式只能是 ${METHODS.join('、')}（当前 ${method}）`);
    } else if (arg === '--wait-ci' || arg.startsWith('--wait-ci=')) {
      minutes = parseWaitCi(arg === '--wait-ci' ? true : arg.slice('--wait-ci='.length));
    } else if (arg.startsWith('-') || pr !== undefined) throw new Error('未知参数：' + arg);
    else pr = arg;
  }
  checkReviewArgs({ review, reviewCommit });
  // 只在给了复审结论时带上这两项：返回形状对旧调用方保持不变
  return { pr: prNumber(pr), method, waitMinutes: minutes ?? (update ? CI_WAIT_DEFAULT_MINUTES : null), update, ...checkReviewArgs({ review, reviewCommit }) };
}

/** 将配置的基准分支拆成 fetch 的远端和分支名；远端默认分支通过符号引用解析。 */
function fetchTarget(root, config, runGit = git) {
  const base = resolveBase(root, config.base);
  const ref = runGit(root, ['rev-parse', '--symbolic-full-name', '--verify', base]);
  if (!ref.ok) throw new Error('无法解析基准分支 ' + base + '：' + ref.err.trim());
  const full = ref.out.trim();
  if (full.startsWith('refs/heads/')) return { remote: 'origin', branch: full.slice('refs/heads/'.length) };
  if (!full.startsWith('refs/remotes/')) throw new Error('无法确定要抓取的基准分支：' + base);
  return splitRemoteRef(root, full);
}

/** 要求 GitHub 只更新读过的 PR 头。区分新推送和冲突，失败时交由队列报告并释放锁。 */
function updateBranch(root, pr, gh, head) {
  const result = gh(['api', '--method', 'PUT', `repos/{owner}/{repo}/pulls/${pr}/update-branch`, '-f', 'expected_head_sha=' + head], root);
  if (result?.status === 0 && !result.error) return;
  const detail = [result?.stderr, result?.stdout].filter(Boolean).join('\n').trim();
  if (/\b422\b/.test(detail) && /expected[_ ]head[_ ]sha.*(?:match|mismatch)|head (?:branch|ref|sha).*?(?:modified|changed|mismatch)/i.test(detail)) {
    throw new Error('PR 在读取与更新之间有新推送，停止');
  }
  throw new Error(`更新 PR 分支失败：${result?.error?.message || detail || '无法取得 update-branch 的响应'}`);
}

/** 更新后的 PR 头须在一分钟内变化；每次查询按单调时钟受剩余预算约束，超时、关闭、草稿、冲突或读取失败均停止。 */
function updatedHead({ root, pr, gh, sleep, now, pollMs }, oldHead) {
  const deadline = now() + 60000;
  for (;;) {
    const remaining = deadline - now();
    if (remaining <= 0) throw new Error('更新后确认超时：更新分支后等了 60 秒，PR 最终提交仍未变化');
    let out;
    try {
      out = runGh(gh, ['pr', 'view', pr, '--json', 'state,isDraft,headRefOid,mergeable,mergeStateStatus'], root, { timeoutMs: Math.max(1, Math.ceil(remaining)) });
    } catch (e) {
      if (e.code === 'EK_GH_TIMEOUT') throw new Error('更新后确认超时：PR 查询在剩余预算内没有返回');
      throw e;
    }
    if (now() > deadline) throw new Error('更新后确认超时：最后一次查询在 60 秒上限之后才返回');
    const view = JSON.parse(out);
    if (view.state !== 'OPEN') throw new Error(`PR #${pr} 不是打开状态（${view.state}）`);
    if (view.isDraft) throw new Error(draftHint(pr));
    if (!view.headRefOid) throw new Error('更新后读不到 PR 最终提交');
    if (view.headRefOid !== oldHead) {
      if (view.mergeable === 'CONFLICTING' || view.mergeStateStatus === 'DIRTY') throw new Error('更新分支后仍有合并冲突');
      return view.headRefOid;
    }
    const left = deadline - now();
    if (left <= 0) throw new Error('更新后确认超时：更新分支后等了 60 秒，PR 最终提交仍未变化');
    sleep(Math.min(left, pollMs));
  }
}

/** 从 GitHub PR 或远端地址取小写的 owner/repo，本地路径与其他主机返回 null。 */
function githubRepo(address) {
  if (!address) return null;
  const scp = /^git@(?:ssh\.)?github\.com:(.+)$/i.exec(address);
  let repoPath = scp?.[1];
  if (!scp) {
    if (!URL.canParse(address)) return null;
    const url = new URL(address);
    if (!['github.com', 'ssh.github.com'].includes(url.hostname.toLowerCase()) || !['https:', 'ssh:'].includes(url.protocol)) return null;
    repoPath = url.pathname.slice(1);
  }
  const match = /^([\w.-]+)\/([\w.-]+)(?:\/pull\/\d+)?\/?$/i.exec(repoPath);
  return match ? `${match[1]}/${match[2].replace(/\.git$/i, '')}`.toLowerCase() : null;
}

/** 队列只回显已识别的 GitHub 仓库名，原始地址可能携带凭据。 */
function displayAddress(address) {
  if (!address) return '缺失';
  const repo = githubRepo(address);
  return repo ? 'github.com/' + repo : '地址格式未识别，未回显';
}

/** 队列的 gh 调用统一指向抓取仓库；无法识别仓库时沿用调用方的 gh。 */
function bindGh(gh, repo) {
  if (!repo) return gh;
  return (args, cwd, opts) => {
    if (args[0] === 'pr') return gh([...args, '--repo', 'github.com/' + repo], cwd, opts);
    if (args[0] === 'api') {
      const apiArgs = args.map((arg) => arg.replaceAll('{owner}/{repo}', repo));
      return gh([...apiArgs, '--hostname', 'github.com'], cwd, opts);
    }
    return gh(args, cwd, opts);
  };
}

/** 持合并队列锁时抓取两个私有引用，避免其他工作树的 fetch 覆盖比较依据；更新和等 CI 均不持 PR 锁。 */
function mergeQueued(opts, config, notes) {
  const { root, pr, minutes, method, review, reviewCommit } = opts;
  const run = (args, failureHint) => {
    const result = opts.git(root, args);
    if (!result.ok) throw new Error(`git ${args[0]} 失败：${failureHint || result.err.trim() || '无法取得结果'}`);
    return result.out.trim();
  };
  const { remote, branch } = fetchTarget(root, config, opts.git);
  const fetchUrl = () => run(['remote', 'get-url', remote], '无法读取抓取远端的地址');
  const initialUrl = fetchUrl();
  const boundRepo = githubRepo(initialUrl);
  const gh = bindGh(opts.gh, boundRepo);
  const requireBase = (st, remoteUrl = fetchUrl()) => {
    const remoteRepo = githubRepo(remoteUrl);
    if (boundRepo && remoteRepo !== boundRepo) {
      throw new Error(`抓取远端的仓库身份在排队期间变化（入队时 ${displayAddress(initialUrl)}，当前 ${displayAddress(remoteUrl)}），不经队列合并`);
    }
    if (st.baseRef !== branch) throw new Error(`PR 的目标分支是 ${st.baseRef ?? '（未知）'}，与配置的基准分支 ${branch} 不一致，不经队列合并`);
    const prRepo = githubRepo(st.url);
    if (!prRepo || !remoteRepo) {
      const unknown = [!prRepo && 'PR 地址', !remoteRepo && '抓取远端'].filter(Boolean).join('与');
      const note = `仓库身份未核验：无法解析${unknown}（PR 地址 ${displayAddress(st.url)}，抓取远端 ${displayAddress(remoteUrl)}）`;
      if (!notes.includes(note)) notes.push(note);
    } else if (prRepo !== remoteRepo) {
      throw new Error(`PR 属于 ${displayAddress(st.url)}，抓取的远端指向 ${displayAddress(remoteUrl)}，不经队列合并`);
    }
  };
  requireBase(readPr(root, pr, gh), initialUrl);
  const ref = 'refs/engineering-gate/merge-queue/' + randomUUID();
  const fetchTips = () => {
    run(['fetch', '--atomic', '--no-tags', '--no-write-fetch-head', '--', remote,
      '+refs/heads/' + branch + ':' + ref + '/base', '+refs/pull/' + pr + '/head:' + ref + '/pr'],
      '请检查远端访问权限，以及基准分支和 PR 引用是否存在');
    const base = run(['rev-parse', '--verify', ref + '/base^{commit}']);
    const head = run(['rev-parse', '--verify', ref + '/pr^{commit}']);
    return { head, base, behind: run(['merge-base', base, head]) !== base };
  };
  const requireHead = (expected, actual) => {
    if (actual !== expected) throw new Error(`最终提交已变化：预期 ${expected.slice(0, 12)}，当前 ${actual.slice(0, 12)}`);
  };
  try {
    let tips = fetchTips();
    // lite 带复审时，更新远端之前先核对复审结论能否绑定当前 PR 头：已经过期的不去改写分支、触发 CI（锁内合并时还会再核一次）
    if (config.mode === 'lite' && opts.review !== undefined) {
      const bound = bindReview(root, config, opts.reviewCommit, tips.head);
      if (bound.problem) throw new Error(bound.problem + '（排队更新之前核对）');
    }
    for (let round = 1; round <= 3; round++) {
      if (tips.behind) {
        const st = readPr(root, pr, gh);
        requireBase(st);
        if (st.state !== 'OPEN') throw new Error(`PR #${pr} 不是打开状态（${st.state}）`);
        if (st.draft) throw new Error(draftHint(pr));
        requireHead(tips.head, st.head);
        updateBranch(root, pr, gh, st.head);
        const updated = updatedHead({ ...opts, gh }, tips.head);
        tips = fetchTips();
        requireHead(updated, tips.head);
        notes.push(`第 ${round} 轮已更新分支，最终提交 ${tips.head.slice(0, 12)}`);
      } else notes.push(`第 ${round} 轮已包含主干，无需更新，最终提交 ${tips.head.slice(0, 12)}`);
      const policy = configAtRev(root, tips.base) ?? config;
      const waited = waitForCi({ ...opts, gh, minutes, requiredChecks: policy.requiredChecks, expectHead: tips.head });
      if (!waited.ok) return { ok: false, problems: waited.lines, notes, head: waited.head, ci: waited.st?.ci ?? null };
      requireBase(waited.st);
      notes.push(...waited.lines);
      const latest = fetchTips();
      requireHead(tips.head, latest.head);
      if (!latest.behind) {
        const merged = mergePr({ root, pr, method, gh, expectHead: latest.head, baseTip: latest.base, expectBaseRef: branch, review, reviewCommit });
        notes.push(...merged.notes);
        return { ...merged, notes };
      }
      notes.push(`第 ${round} 轮等 CI 期间主干又前进，PR 已落后`);
      tips = latest;
    }
    throw new Error('三轮更新后仍落后主干，停止合并');
  } finally {
    for (const suffix of ['/pr', '/base']) {
      const removed = opts.git(root, ['update-ref', '-d', ref + suffix]);
      if (!removed.ok) notes.push(`临时引用 ${ref + suffix} 清理失败：${removed.err.trim()}`);
    }
  }
}

/** 按分钟上限排队、更新及等 CI，最终由 PR 锁内的合并入口复核。所有失败返回 problems；Git、gh 与时钟可注入。 */
export function mergeWithUpdate({ root, pr, method = 'squash', minutes = CI_WAIT_DEFAULT_MINUTES, gh = defaultGh,
  git: runGit = git, sleep = sleepMs, now = monotonicMs, pollMs = CI_POLL_MS, review, reviewCommit }) {
  const notes = [];
  try {
    const no = prNumber(pr);
    const waitMs = parseWaitCi(minutes) * 60000;
    if (!METHODS.includes(method)) throw new Error(`合并方式只能是 ${METHODS.join('、')}（当前 ${method}）`);
    ({ review, reviewCommit } = checkReviewArgs({ review, reviewCommit })); // 取队列锁、更新远端之前
    return withLock(root, 'merge-queue', () => {
      const config = loadConfig(root);
      assertPolicy(config);
      if (config.reviewFlow !== 'pr' && config.mode !== 'lite') throw new Error('本项目未启用 pr 流程，不能排队合并');
      return mergeQueued({ root, pr: no, method, minutes, gh, git: runGit, sleep, now, pollMs, review, reviewCommit }, config, notes);
    }, 'PR 合并队列锁', { waitMs });
  } catch (e) {
    return { ok: false, problems: [`排队合并失败：${e.message}`], notes, head: null, ci: null };
  }
}

/** 根据命令行选择是否排队或等 CI；单独等待时只在最后复查和执行合并时取 PR 锁。 */
function runMerge(root, args) {
  const { pr, method, waitMinutes, update, review, reviewCommit } = args;
  if (update) return mergeWithUpdate({ root, pr, method, minutes: waitMinutes, review, reviewCommit });
  if (waitMinutes === null) return mergePr({ root, pr, method, review, reviewCommit });
  const config = loadConfig(root);
  assertPolicy(config);
  if (config.reviewFlow !== 'pr' && config.mode !== 'lite') throw new Error('本项目未启用 pr 流程，不能等待 PR 合并');
  const waited = waitForCi({ root, pr, requiredChecks: config.requiredChecks, minutes: waitMinutes });
  if (!waited.ok) return { ok: false, problems: waited.lines, notes: [], head: waited.head, ci: waited.st?.ci ?? null };
  return mergePr({ root, pr, method, expectHead: waited.head, review, reviewCommit });
}

if (isMain(import.meta.url)) {
  try {
    const args = parseMergeArgs(process.argv.slice(2));
    const { pr, method } = args;
    const res = runMerge(repoRoot(), args);
    for (const l of ciLines(res.ci)) console.log(l);
    for (const n of res.notes) console.log(n);
    if (res.ok) {
      console.log(`已合并 PR #${pr}（${method}，最终提交 ${res.head.slice(0, 12)}）`);
      process.exit(0);
    }
    if (res.pending) {
      console.log(`PR #${pr} 已受理、待合并，请保留分支`);
      process.exit(2);
    }
    console.error(`合并入口未通过，PR #${pr}：`);
    for (const p of res.problems) console.error(`  - ${p}`);
    process.exit(1);
  } catch (e) {
    console.error(`合并入口出错：${e.message}`);
    process.exit(1);
  }
}
