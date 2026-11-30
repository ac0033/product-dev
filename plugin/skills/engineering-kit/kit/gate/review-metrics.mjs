// 只读汇总各 PR 的复审登记。collectMetrics 返回 prs、summary、badLines 和 skippedDirs。
// 每个 PR 含 pr、rounds、missedLater、accepts、closes、outOfBand、lastAt、dataMissing；占比以 0 到 1 表示。
// rounds 是“登记过 fail 的不同提交数”，不含 outOfBand 为 true 的越权登记（没有这个字段的 0.10.1 之前的记录照常计入）。它不是复审轮次引擎的轮次：
// 最后一轮重新绑定到更早失败过的提交时，该提交只算一次（引擎会把它另计为最后一轮）；这里衡量的是出过多少个不同的失败提交。
// firstPassRate 是一轮通过的 PR 占比：没有任何不通过登记，且同一个被审提交上代码复审为 pass 或 accept、一致性审为 pass、defer 或 accept。
// unavailable 单列没有 log.jsonl、读不出或只有坏行的 PR（{ pr, reason }），它们不计入 prs 和汇总，其他 PR 照常统计。
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { gitCommonDir, isMain, repoRoot } from './lib.mjs';

function readLog(log, pr, badLines) {
  const text = fs.readFileSync(log, 'utf8'); // 缺文件、读不出由调用方按 PR 单列
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  const records = [];
  lines.forEach((line, i) => {
    try {
      const r = JSON.parse(line);
      // 按登记写入端（review.mjs）的格式校验：结构损坏的行不能改变轮次、最近时间或汇总分母
      if (!r || typeof r !== 'object') throw new Error('登记不是对象');
      if (!['code', 'consistency', 'close'].includes(r.kind)) throw new Error(`kind 不合法（${JSON.stringify(r.kind)}）`);
      if (!['pass', 'fail', 'defer', 'accept', 'close'].includes(r.verdict)) throw new Error(`verdict 不合法（${JSON.stringify(r.verdict)}）`);
      if (typeof r.headSha !== 'string' || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(r.headSha)) throw new Error(`headSha 不是 40 或 64 位提交号（${JSON.stringify(r.headSha)}）`);
      if (typeof r.at !== 'string' || !Number.isFinite(Date.parse(r.at))) throw new Error('时间无效');
      records.push({ ...r, line: i + 1 });
    } catch (error) {
      badLines.push({ pr, line: i + 1, reason: error.message });
    }
  });
  return records;
}

function summarizePr(pr, records, lastAt) {
  const failedHeads = new Set();
  const row = { pr, rounds: 0, missedLater: 0, accepts: 0, closes: 0, outOfBand: 0, lastAt, dataMissing: [] };
  let firstHead;
  for (const r of records) {
    if (r.kind === 'close') row.closes++;
    if (r.verdict === 'accept') row.accepts++;
    // 经用户决定才登记的越权登记不计入轮次（与 review-rounds.mjs 的 roundState 同口径），也不决定哪一轮是第一轮；次数单列
    if (r.outOfBand === true) {
      row.outOfBand++;
      continue;
    }
    if (r.verdict !== 'fail') continue;
    failedHeads.add(r.headSha);
    firstHead ??= r.headSha;
    if (r.headSha === firstHead) continue;
    try {
      // data 只认复审数据副本的绝对路径且必须是普通文件：整数会被当成文件描述符、相对路径会按当前目录解析、特殊文件可能读阻塞
      if (typeof r.data !== 'string' || !path.isAbsolute(r.data)) throw new Error('data 不是复审数据副本的绝对路径');
      if (!fs.statSync(r.data, { throwIfNoEntry: false })?.isFile()) throw new Error('data 指向的不是普通文件');
      const data = JSON.parse(fs.readFileSync(r.data, 'utf8'));
      if (!Array.isArray(data?.findings)) throw new Error('数据副本缺少 findings 数组');
      row.missedLater += data.findings.filter((f) => f?.tag === '原先漏检').length;
    } catch (error) {
      row.dataMissing.push({ line: r.line, file: r.data ?? null, reason: error.message });
    }
  }
  row.rounds = failedHeads.size;
  return row;
}

/** 同一个被审提交上两种审查都已放行：代码复审 pass 或 accept，一致性审 pass、defer 或 accept。 */
function passedBoth(records) {
  const heads = new Set(records.map((r) => r.headSha));
  return [...heads].some((h) => records.some((r) => r.headSha === h && r.kind === 'code' && ['pass', 'accept'].includes(r.verdict))
    && records.some((r) => r.headSha === h && r.kind === 'consistency' && ['pass', 'defer', 'accept'].includes(r.verdict)));
}

/** 按最近登记时间选择 PR，保留其完整轮次历史；坏行与损坏的数据副本单列。 */
export function collectMetrics({ commonDir, now = Date.now(), sinceDays = null }) {
  const dir = path.join(commonDir, 'engineering-gate', 'pr');
  const cutoff = sinceDays === null ? -Infinity : new Date(now).getTime() - sinceDays * 86400000;
  const prs = [], badLines = [], skippedDirs = [], unavailable = [];
  let firstPass = 0;
  const dirs = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : [];
  for (const entry of dirs) {
    if (!entry.isDirectory()) continue;
    if (!/^\d+$/.test(entry.name)) {
      skippedDirs.push(entry.name);
      continue;
    }
    let records;
    try {
      records = readLog(path.join(dir, entry.name, 'log.jsonl'), entry.name, badLines);
    } catch (error) {
      unavailable.push({ pr: entry.name, reason: error.code === 'ENOENT' ? '没有 log.jsonl' : `日志读不出：${error.code ?? error.message}` });
      continue;
    }
    if (!records.length) {
      unavailable.push({ pr: entry.name, reason: '日志里没有可用的登记（只有坏行或为空）' });
      continue;
    }
    const lastAt = records.reduce((last, r) => Date.parse(r.at) > Date.parse(last) ? r.at : last, records[0].at);
    if (Date.parse(lastAt) < cutoff) continue;
    const row = summarizePr(entry.name, records, lastAt);
    prs.push(row);
    if (!row.rounds && passedBoth(records)) firstPass++;
  }
  prs.sort((a, b) => Number(a.pr) - Number(b.pr));
  const sum = (key) => prs.reduce((n, p) => n + p[key], 0);
  const summary = { prCount: prs.length, averageRounds: prs.length ? sum('rounds') / prs.length : 0,
    firstPassRate: prs.length ? firstPass / prs.length : 0, missedLater: sum('missedLater'), accepts: sum('accepts'), closes: sum('closes') };
  return { prs, summary, badLines, skippedDirs, unavailable };
}

function table({ prs, summary: s, badLines, skippedDirs, unavailable }) {
  const lines = [`共 ${s.prCount} 个 PR，平均失败轮次 ${s.averageRounds.toFixed(2)}，一轮通过 ${(100 * s.firstPassRate).toFixed(1)}%，后续发现原先漏检 ${s.missedLater} 条，接受风险 ${s.accepts} 次，收口 ${s.closes} 次`,
    'PR\t失败轮次\t后续漏检\t接受风险\t收口\t最后登记时间'];
  for (const p of prs) lines.push([p.pr, p.rounds, p.missedLater, p.accepts, p.closes, p.lastAt].join('\t'));
  for (const p of prs) for (const missing of p.dataMissing) lines.push(`PR ${p.pr} 第 ${missing.line} 行复审数据缺失：${missing.reason}`);
  for (const bad of badLines) lines.push(`PR ${bad.pr} 第 ${bad.line} 行登记损坏：${bad.reason}`);
  for (const u of unavailable) lines.push(`PR ${u.pr} 不计入统计：${u.reason}`);
  if (skippedDirs.length) lines.push(`跳过非数字目录：${skippedDirs.join('、')}`);
  return lines.join('\n');
}

if (isMain(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { since: { type: 'string' }, json: { type: 'boolean' } } });
    const sinceDays = values.since === undefined ? null : Number(values.since);
    if (sinceDays !== null && (!values.since.trim() || !Number.isFinite(sinceDays) || sinceDays < 0)) throw new Error('--since 须为非负天数');
    const result = collectMetrics({ commonDir: gitCommonDir(repoRoot()), sinceDays });
    console.log(values.json ? JSON.stringify(result) : table(result));
  } catch (error) {
    console.error(`复审指标读取失败：${error.message}`);
    process.exitCode = 1;
  }
}
