// 测试台账测试（规格 spec-CD 第 2 节）：JUnit 解析、台账条目、台账读写合并、报告、record / report 命令行。
// 业务含义：台账是“各测试文件每次运行的结果”的长期记录，用来发现从不失败的测试、不稳定的测试和长期没被触发的测试；
// 记录失败不能影响测试结论，所以解析、归属、去重这些环节都要有确定的行为。
// 用动态 import 加载被测模块：实现还没有时每条用例各自失败，而不是整个文件加载失败。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { nodeTestXml, pytestXml, vitestXml } from './fixtures/junit-samples.mjs';
import { commitAll, git, tmpDir, tmpRepo, write } from './helpers.mjs';

const lib = () => import('../gate/test-ledger.mjs');
const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'gate', 'test-ledger.mjs');
const NOW = '2026-11-27T00:00:00.000Z';
const DAY = 86400000;

/** 在仓库里运行 test-ledger 命令行。 */
function cli(root, args, env) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: root, encoding: 'utf8', env: env ?? process.env });
}

/** 已提交一份基线的仓库，带 tests/ 下几个真实存在的测试文件（JUnit 归属判断要看文件是否存在）。 */
function repoWithTests() {
  const root = tmpRepo();
  for (const f of ['tests/a.test.mjs', 'tests/b.test.mjs', 'tests/a&b.test.mjs', 'tests/test_a.py', 'tests/foo.test.ts', 'src/x.mjs']) write(root, f, '// x\n');
  commitAll(root, 'base');
  return root;
}

/** 一条合格的台账条目（文件级），overrides 覆盖字段。 */
function entry(overrides = {}) {
  return {
    schema: 'ek-test-ledger/1', at: NOW, runId: 'ci-1-1-linux', source: 'ci', commit: 'a'.repeat(40), mode: 'full', os: 'linux',
    file: 'tests/a.test.mjs', layer: 'unit', result: 'pass', tests: 3, failures: 0, skipped: 0, durationMs: 12, changed: [], note: null,
    ...overrides,
  };
}

const ago = (days) => new Date(Date.parse(NOW) - days * DAY).toISOString();
const slash = (p) => p.split(path.sep).join('/');
const names = (list) => list.map((x) => (typeof x === 'string' ? x : x.file));
/** 把任意嵌套值里的数字都收集出来（报告里各统计项的字段名规格没写死，按数值核对）。 */
const numbersIn = (v) => (typeof v === 'number' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(numbersIn) : []);

// ---------- C4 JUnit 解析 ----------

test('C4 JUnit：node --test 真实格式——顶层 testcase 带 file、testsuite 内用例归属 testsuite@file、注释跳过、失败只算一次、耗时按秒求和', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const a = path.join(root, 'tests', 'a.test.mjs');
  const b = path.join(root, 'tests', 'b.test.mjs');
  const r = parseJUnit(nodeTestXml({ a, b }), { root });
  assert.equal(r.ok, true, JSON.stringify(r));
  const by = Object.fromEntries(r.files.map((f) => [f.file, f]));
  assert.deepEqual(Object.keys(by).sort(), ['tests/a.test.mjs', 'tests/b.test.mjs'], '绝对路径转成相对仓库根、正斜杠');
  assert.deepEqual([by['tests/a.test.mjs'].tests, by['tests/a.test.mjs'].failures, by['tests/a.test.mjs'].skipped], [2, 0, 0], '同一文件的多个用例合并计数');
  assert.equal(by['tests/a.test.mjs'].durationMs, 750, '0.25 + 0.5 秒 = 750 毫秒');
  assert.deepEqual([by['tests/b.test.mjs'].tests, by['tests/b.test.mjs'].failures], [2, 1], '同时有 failure 属性与 failure 子元素的用例只算一次失败');
});

test('C4 JUnit：testsuite 没有 file 且名字不是文件、用例也没有 file → （未知文件）', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const xml = '<?xml version="1.0"?>\n<testsuites><testsuite name="grp" tests="1"><testcase name="x" classname="test" time="0.1"/></testsuite></testsuites>';
  const r = parseJUnit(xml, { root });
  assert.equal(r.ok, true);
  assert.deepEqual(r.files.map((f) => f.file), ['（未知文件）']);
});

test('C4 JUnit：归属顺序——testcase@file 优先于 testsuite@file', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const xml = `<testsuites><testsuite name="s" file="${path.join(root, 'tests', 'b.test.mjs')}"><testcase name="t" file="${path.join(root, 'tests', 'a.test.mjs')}"/></testsuite></testsuites>`;
  assert.deepEqual(parseJUnit(xml, { root }).files.map((f) => f.file), ['tests/a.test.mjs']);
});

test('C4 JUnit：vitest 式——testsuite name 是仓库里存在的相对文件路径', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const r = parseJUnit(vitestXml('tests/foo.test.ts'), { root });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.files.length, 1);
  assert.deepEqual([r.files[0].file, r.files[0].tests, r.files[0].failures], ['tests/foo.test.ts', 2, 1]);
  assert.equal(r.files[0].durationMs, 400, '0.1 + 0.3 秒');
});

test('C4 JUnit：pytest 式——classname 点号换斜杠加 .py 后存在则归属该文件；不存在则 （未知文件）；跳过计数', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const r = parseJUnit(pytestXml('tests.test_a'), { root });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.files.map((f) => f.file), ['tests/test_a.py']);
  assert.equal(r.files[0].skipped, 1);
  assert.equal(r.files[0].failures, 0);
  assert.deepEqual(parseJUnit(pytestXml('tests.test_missing'), { root }).files.map((f) => f.file), ['（未知文件）']);
});

test('C4 JUnit：error 子元素算失败；skipped 子元素算跳过', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const f = path.join(root, 'tests', 'a.test.mjs');
  const xml = `<testsuites><testsuite name="s" file="${f}"><testcase name="e"><error message="boom"/></testcase><testcase name="s1"><skipped/></testcase><testcase name="s2"><skipped message="x"/></testcase></testsuite></testsuites>`;
  const [one] = parseJUnit(xml, { root }).files;
  assert.equal(one.failures, 1);
  assert.equal(one.skipped, 2);
});

test('C4 JUnit：实体解码（&amp; 等）；注释与 CDATA 里的 testcase 文字不当真', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const f = path.join(root, 'tests', 'a&b.test.mjs').replace(/&/g, '&amp;');
  const ghost = path.join(root, 'tests', 'b.test.mjs');
  const xml = `<testsuites><!-- <testcase name="ghost" file="${ghost}"/> --><testsuite name="s"><testcase name="q &quot;x&quot; &lt;y&gt;" file="${f}"><failure><![CDATA[</testcase><testcase name="ghost2" file="${ghost}"/>]]></failure></testcase></testsuite></testsuites>`;
  const r = parseJUnit(xml, { root });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.files.map((x) => x.file), ['tests/a&b.test.mjs'], '实体已解码，注释和 CDATA 里的文字不产生用例');
  assert.deepEqual([r.files[0].tests, r.files[0].failures], [1, 1]);
});

test('C4 JUnit：root 之外的绝对路径保留原样（含 Windows 盘符反斜杠写法）', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const outside = 'Q:\\somewhere\\else\\t\\x.test.mjs';
  const xml = `<testsuites><testcase name="t" classname="test" file="${outside}"/></testsuites>`;
  assert.deepEqual(parseJUnit(xml, { root }).files.map((f) => f.file), [outside]);
});

test('C4 JUnit：Windows 绝对路径（反斜杠、盘符大小写不同）转成相对路径', { skip: process.platform !== 'win32' && 'Windows 专有写法' }, async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const swap = (p) => (p[0] === p[0].toLowerCase() ? p[0].toUpperCase() : p[0].toLowerCase()) + p.slice(1);
  const win = swap(path.join(root, 'tests', 'a.test.mjs')).replace(/\//g, '\\');
  const xml = `<testsuites><testcase name="t" classname="test" file="${win}"/></testsuites>`;
  assert.deepEqual(parseJUnit(xml, { root }).files.map((f) => f.file), ['tests/a.test.mjs']);
});

test('C4 JUnit：损坏的 XML、不是 XML、根元素不对、标签不配对 → ok: false 带原因', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  for (const bad of ['not xml at all', '', '<html><body/></html>', '<testsuites><testsuite name="x"><testcase name="t"></testsuite></testsuites>', '<testsuites><testsuite name="x">']) {
    const r = parseJUnit(bad, { root });
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.ok(typeof r.error === 'string' && r.error.length > 0, 'error 要有内容');
  }
});

// ---------- C2/C5 layerOf、buildEntries ----------

test('C2 分层：按 testLayers 顺序取第一个命中的层；都不命中或没配为 未分层', async () => {
  const { layerOf } = await lib();
  const layers = [{ name: 'unit', paths: ['tests/unit/**'] }, { name: 'all', paths: ['tests/**'] }];
  assert.equal(layerOf('tests/unit/a.test.mjs', layers), 'unit');
  assert.equal(layerOf('tests/other/b.test.mjs', layers), 'all', '第一个没命中，取下一个命中的');
  assert.equal(layerOf('src/x.mjs', layers), '未分层');
  assert.equal(layerOf('tests/a.test.mjs', []), '未分层');
  assert.equal(layerOf('tests/a.test.mjs', undefined), '未分层');
});

const BASE_ARGS = { exitCode: 0, source: 'ci', commit: 'c'.repeat(40), mode: 'full', os: 'linux', changed: ['src/x.mjs'], testLayers: [{ name: 'unit', paths: ['tests/**'] }], testReportsConfigured: true, at: NOW, runId: 'ci-9-1-linux' };
const junit = (cases) => `<testsuites>${cases}</testsuites>`;
const tc = (file, inner = '') => `<testcase name="t" classname="test" file="${file}" time="0.1">${inner}</testcase>`;

test('C5 条目：没配 testReports → 一条命令级条目，result 按退出码，note 为 未配置 testReports，字段透传', async () => {
  const { buildEntries } = await lib();
  const ok = buildEntries({ ...BASE_ARGS, testReportsConfigured: false, reports: [], exitCode: 0 });
  assert.equal(ok.length, 1);
  assert.equal(ok[0].schema, 'ek-test-ledger/1');
  assert.deepEqual([ok[0].file, ok[0].result, ok[0].note, ok[0].layer], [null, 'pass', '未配置 testReports', '未分层']);
  assert.deepEqual([ok[0].at, ok[0].runId, ok[0].source, ok[0].commit, ok[0].mode, ok[0].os, ok[0].changed], [NOW, 'ci-9-1-linux', 'ci', 'c'.repeat(40), 'full', 'linux', ['src/x.mjs']]);
  const bad = buildEntries({ ...BASE_ARGS, testReportsConfigured: false, reports: [], exitCode: 2 });
  assert.deepEqual([bad[0].file, bad[0].result], [null, 'fail']);
});

test('C5 条目：配了 testReports 但没有报告 → 命令级，note 为 未找到 JUnit 报告', async () => {
  const { buildEntries } = await lib();
  const [e, ...rest] = buildEntries({ ...BASE_ARGS, reports: [], exitCode: 1 });
  assert.equal(rest.length, 0);
  assert.deepEqual([e.file, e.result, e.note], [null, 'fail', '未找到 JUnit 报告']);
});

test('C5 条目：某份报告解析失败 → 该份记一条命令级 JUnit 解析失败，其余照常', async () => {
  const { buildEntries } = await lib();
  const reports = [{ path: 'r1.xml', text: '<<<坏的' }, { path: 'r2.xml', text: junit(tc('tests/a.test.mjs')) }];
  const out = buildEntries({ ...BASE_ARGS, reports });
  const cmd = out.filter((e) => e.file === null);
  assert.equal(cmd.length, 1);
  assert.match(cmd[0].note, /^JUnit 解析失败：/);
  const files = out.filter((e) => e.file !== null);
  assert.deepEqual(files.map((e) => [e.file, e.result, e.layer]), [['tests/a.test.mjs', 'pass', 'unit']]);
});

test('C5 条目：全部解析成功 → 每个文件一条；有失败为 fail，全部跳过为 skip，否则 pass；统计与分层带上', async () => {
  const { buildEntries } = await lib();
  const xml = junit([
    tc('tests/a.test.mjs'), tc('tests/a.test.mjs'),
    tc('tests/b.test.mjs', '<failure message="x"/>'),
    tc('tests/c.test.mjs', '<skipped/>'),
  ].join(''));
  const out = buildEntries({ ...BASE_ARGS, exitCode: 1, reports: [{ path: 'r.xml', text: xml }] });
  const by = Object.fromEntries(out.map((e) => [e.file, e]));
  assert.equal(out.length, 3, '有失败用例，退出码非 0 与报告一致，不再追加命令级条目');
  assert.deepEqual([by['tests/a.test.mjs'].result, by['tests/a.test.mjs'].tests, by['tests/a.test.mjs'].failures], ['pass', 2, 0]);
  assert.deepEqual([by['tests/b.test.mjs'].result, by['tests/b.test.mjs'].failures], ['fail', 1]);
  assert.deepEqual([by['tests/c.test.mjs'].result, by['tests/c.test.mjs'].skipped], ['skip', 1]);
  assert.equal(by['tests/a.test.mjs'].layer, 'unit');
  assert.equal(by['tests/a.test.mjs'].note, null);
});

test('C5 条目：命令退出码非 0 而所有文件级条目都是 pass → 另加一条命令级 fail', async () => {
  const { buildEntries } = await lib();
  const reports = [{ path: 'r.xml', text: junit(tc('tests/a.test.mjs')) }];
  const out = buildEntries({ ...BASE_ARGS, exitCode: 1, reports });
  assert.equal(out.length, 2);
  const cmd = out.find((e) => e.file === null);
  assert.deepEqual([cmd.result, cmd.note], ['fail', '测试命令失败，但报告里没有失败用例']);
  assert.equal(buildEntries({ ...BASE_ARGS, exitCode: 0, reports }).length, 1, '退出码 0 不追加');
});

// ---------- 台账文件 ----------

test('C3 台账路径：ledgerFile 在 git 公共目录的 engineering-gate/test-ledger.jsonl', async () => {
  const { ledgerFile } = await lib();
  const root = tmpRepo();
  commitAll(root, 'base');
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
  assert.equal(path.resolve(ledgerFile(root)), path.resolve(common, 'engineering-gate', 'test-ledger.jsonl'));
});

test('C3 台账读写：appendEntries 建目录并逐行追加；readLedger 返回条目与坏行（解析失败、schema 不对的物理行号）；文件不存在返回空', async () => {
  const { appendEntries, readLedger } = await lib();
  const dir = tmpDir('ekit-ledger-');
  const file = path.join(dir, 'deep', 'er', 'ledger.jsonl');
  assert.deepEqual(readLedger(file), { entries: [], bad: [] });
  appendEntries(file, [entry({ runId: 'r1' }), entry({ runId: 'r2' })]);
  appendEntries(file, [entry({ runId: 'r3' })]);
  assert.equal(fs.readFileSync(file, 'utf8').trim().split('\n').length, 3, '每条一行、追加不覆盖');
  fs.appendFileSync(file, 'this is not json\n');
  fs.appendFileSync(file, `${JSON.stringify({ schema: 'other/9', file: 'x' })}\n`);
  appendEntries(file, [entry({ runId: 'r4' })]);
  const got = readLedger(file);
  assert.deepEqual(got.entries.map((e) => e.runId), ['r1', 'r2', 'r3', 'r4']);
  assert.deepEqual(got.bad, [4, 5], '坏行用物理行号（从 1 数）');
});

// ---------- C5 报告 ----------

test('C5 报告：始终通过 / 始终失败 / 不稳定分类，只看文件级条目（命令级与 （未知文件） 不参与）', async () => {
  const { buildReport } = await lib();
  const es = [
    ...[1, 2, 3].map((i) => entry({ runId: `p${i}`, file: 'tests/a.test.mjs', at: ago(i) })),
    ...[1, 2].map((i) => entry({ runId: `f${i}`, file: 'tests/b.test.mjs', result: 'fail', failures: 1, at: ago(i) })),
    ...[1, 2, 3].map((i) => entry({ runId: `m${i}`, file: 'tests/c.test.mjs', at: ago(i) })),
    entry({ runId: 'm4', file: 'tests/c.test.mjs', result: 'fail', failures: 1, at: ago(4) }),
    entry({ runId: 'u1', file: '（未知文件）' }),
    entry({ runId: 'n1', file: null, layer: '未分层', note: '未配置 testReports' }),
    entry({ runId: 'n2', file: null, layer: '未分层', note: '未配置 testReports' }),
    entry({ runId: 'n3', file: null, layer: '未分层', note: '未找到 JUnit 报告', result: 'fail' }),
  ];
  const r = buildReport(es, { now: NOW });
  assert.notEqual(r.empty, true);
  assert.deepEqual(names(r.alwaysPass).sort(), ['tests/a.test.mjs']);
  assert.deepEqual(names(r.alwaysFail).sort(), ['tests/b.test.mjs']);
  assert.deepEqual(names(r.flaky), ['tests/c.test.mjs']);
  const flaky = r.flaky[0];
  assert.ok(numbersIn(flaky).includes(3) && numbersIn(flaky).includes(1), `不稳定项要附 pass 3 次、fail 1 次：${JSON.stringify(flaky)}`);
  const cmd = JSON.stringify(r.commandLevel);
  assert.ok(cmd.includes('未配置 testReports') && cmd.includes('未找到 JUnit 报告'), cmd);
  assert.ok(numbersIn(r.commandLevel).includes(3) && numbersIn(r.commandLevel).includes(2), `命令级共 3 条，其中未配置 2 条：${cmd}`);
});

test('升级核实 M7：命令级统计同时保留降级原因与结果', async () => {
  const { buildReport, formatReport } = await lib();
  const entries = ['pass', 'fail', 'fail', 'skip'].map((result) =>
    entry({ file: null, result, note: '未配置 testReports' }));
  const report = buildReport(entries);
  assert.deepEqual(report.commandLevel.results, { pass: 1, fail: 2, skip: 1 });
  assert.equal(report.commandLevel.notes['未配置 testReports'], 4);
  const other = entry({ file: null, result: 'fail', note: '未找到 JUnit 报告' });
  const output = formatReport(buildReport([...entries, other]));
  assert.match(output, /未配置 testReports：4 条.*通过 1、失败 2、跳过 1/);
  assert.match(output, /未找到 JUnit 报告：1 条.*通过 0、失败 1、跳过 0/);
  assert.match(formatReport(report), /命令级记录 4 条.*通过 1、失败 2、跳过 1/);
});

test('C5 报告：各层的文件数、运行次数、失败次数、失败率', async () => {
  const { buildReport } = await lib();
  const es = [
    entry({ runId: 'a1', file: 'tests/u1.test.mjs', layer: 'unit' }),
    entry({ runId: 'a2', file: 'tests/u1.test.mjs', layer: 'unit', result: 'fail', failures: 1 }),
    entry({ runId: 'a3', file: 'tests/u2.test.mjs', layer: 'unit' }),
    entry({ runId: 'a4', file: 'tests/u2.test.mjs', layer: 'unit' }),
    entry({ runId: 'b1', file: 'tests/e.test.mjs', layer: 'e2e', result: 'fail', failures: 1 }),
  ];
  const r = buildReport(es, { now: NOW });
  const layer = (name) => (Array.isArray(r.layers) ? r.layers.find((l) => l.name === name || l.layer === name) : r.layers[name]);
  const unit = layer('unit');
  const e2e = layer('e2e');
  assert.ok(unit && e2e, JSON.stringify(r.layers));
  const got = numbersIn(unit);
  for (const n of [2, 4, 1]) assert.ok(got.includes(n), `unit 层应含 ${n}（2 个文件、4 次运行、1 次失败）：${JSON.stringify(unit)}`);
  assert.ok(got.includes(0.25) || got.includes(25), `unit 层失败率 25%：${JSON.stringify(unit)}`);
  assert.ok(numbersIn(e2e).includes(1), JSON.stringify(e2e));
});

test('C5 报告：长期没被触发的测试——testFiles 里最近出现时间早于 now-staleDays 天或从未出现；不传 testFiles 不算这一项', async () => {
  const { buildReport } = await lib();
  const es = [
    entry({ runId: 'x1', file: 'tests/fresh.test.mjs', at: ago(1) }),
    entry({ runId: 'x2', file: 'tests/stale.test.mjs', at: ago(40) }),
    entry({ runId: 'x3', file: 'tests/stale.test.mjs', at: ago(45) }),
  ];
  const testFiles = ['tests/fresh.test.mjs', 'tests/stale.test.mjs', 'tests/never.test.mjs'];
  const r = buildReport(es, { now: NOW, testFiles });
  assert.deepEqual(names(r.untriggered).sort(), ['tests/never.test.mjs', 'tests/stale.test.mjs']);
  assert.deepEqual(names(buildReport(es, { now: NOW, testFiles, staleDays: 50 }).untriggered).sort(), ['tests/never.test.mjs'], 'staleDays 可调，缺省 30');
  const none = buildReport(es, { now: NOW });
  assert.ok(!none.untriggered || none.untriggered.length === 0, 'testFiles 为 null 时不算 untriggered');
});

test('C5 报告：sinceDays 只算窗口内的条目', async () => {
  const { buildReport } = await lib();
  const es = [
    entry({ runId: 'n1', file: 'tests/new.test.mjs', at: ago(2) }),
    entry({ runId: 'o1', file: 'tests/old.test.mjs', result: 'fail', failures: 1, at: ago(40) }),
  ];
  const all = buildReport(es, { now: NOW });
  assert.deepEqual(names(all.alwaysFail), ['tests/old.test.mjs']);
  const recent = buildReport(es, { now: NOW, sinceDays: 7 });
  assert.deepEqual(names(recent.alwaysFail), []);
  assert.deepEqual(names(recent.alwaysPass), ['tests/new.test.mjs']);
  const none = buildReport(es, { now: NOW, sinceDays: 0.5 });
  assert.notEqual(none.empty, true, '台账有历史：窗口里一条都没有不再算空台账');
  assert.equal(none.windowEmpty, true, '而是 windowEmpty');
});

test('C5 报告：空台账返回 empty；formatReport 空台账输出 台账里还没有数据，非空为多行中文且含文件名', async () => {
  const { buildReport, formatReport } = await lib();
  const empty = buildReport([], { now: NOW });
  assert.equal(empty.empty, true);
  assert.match(formatReport(empty), /台账里还没有数据/);
  const text = formatReport(buildReport([entry({ runId: 'p1', file: 'tests/zzz.test.mjs' }), entry({ runId: 'p2', file: 'tests/zzz.test.mjs' })], { now: NOW }));
  assert.ok(text.split('\n').length > 1, '先一行概要，再分节');
  assert.ok(text.includes('tests/zzz.test.mjs'));
});

// ---------- C3/C4 record 命令行 ----------

/** 把 JUnit 文本写到仓库外的临时目录，返回目录。 */
function junitDir(files) {
  const dir = tmpDir('ekit-junit-');
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
}
const readJsonl = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('C3 record：--junit 绝对 glob（CI 写法）、--source/--os/--run-id/--mode/--commit 透传，写 --out，退出码 0（即使测试失败）', () => {
  const root = repoWithTests();
  const dir = junitDir({ 'junit-1.xml': nodeTestXml({ a: path.join(root, 'tests', 'a.test.mjs'), b: path.join(root, 'tests', 'b.test.mjs') }) });
  const out = path.join(dir, 'ledger.jsonl');
  const sha = 'd'.repeat(40);
  const r = cli(root, ['record', '--exit-code', '1', '--source', 'ci', '--junit', `${slash(dir)}/junit-*.xml`, '--mode', 'full', '--commit', sha, '--os', 'linux', '--run-id', 'ci-5-2-linux', '--out', out]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const es = readJsonl(out);
  assert.deepEqual(es.map((e) => e.file).sort(), ['tests/a.test.mjs', 'tests/b.test.mjs']);
  for (const e of es) assert.deepEqual([e.schema, e.source, e.os, e.runId, e.mode, e.commit, e.layer], ['ek-test-ledger/1', 'ci', 'linux', 'ci-5-2-linux', 'full', sha, '未分层'], '没有配置文件时层级全为未分层、不报错');
  assert.equal(es.find((e) => e.file === 'tests/b.test.mjs').result, 'fail');
  assert.match(es[0].at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/, '时间是 UTC ISO 8601');
});

test('C3 record：没给 --junit 且无配置 → 一条命令级条目 未配置 testReports，按退出码；--commit 缺省取 HEAD', () => {
  const root = repoWithTests();
  const head = git(root, ['rev-parse', 'HEAD']).trim();
  const out = path.join(tmpDir('ekit-out-'), 'l.jsonl');
  assert.equal(cli(root, ['record', '--exit-code', '0', '--source', 'local', '--out', out]).status, 0);
  assert.equal(cli(root, ['record', '--exit-code', '4', '--source', 'local', '--out', out]).status, 0);
  const [ok, bad] = readJsonl(out);
  assert.deepEqual([ok.file, ok.result, ok.note, ok.commit, ok.source], [null, 'pass', '未配置 testReports', head, 'local']);
  assert.deepEqual([bad.result], ['fail']);
  assert.equal(readJsonl(out).length, 2, '追加不覆盖');
});

test('C3 record：没给 --junit 时取配置的 testReports，层级按 testLayers', () => {
  const root = repoWithTests();
  write(root, 'engineering.config.json', JSON.stringify({ profile: 2, modules: { gate: { testReports: ['reports/*.xml'], testLayers: [{ name: 'unit', paths: ['tests/**'] }] } }, layout: { sourceGlobs: ['src/**/*.mjs'], testGlobs: ['tests/**/*.test.mjs'] } }));
  write(root, 'reports/j.xml', vitestXml('tests/foo.test.ts'));
  commitAll(root, 'cfg');
  const out = path.join(tmpDir('ekit-out-'), 'l.jsonl');
  const r = cli(root, ['record', '--exit-code', '1', '--source', 'local', '--out', out]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const [e] = readJsonl(out);
  assert.deepEqual([e.file, e.layer, e.result], ['tests/foo.test.ts', 'unit', 'fail']);
});

test('C3 record：--changed-from 给了时 changed 为该修订到 commit 的改动文件（--no-renames）', () => {
  const root = repoWithTests();
  const first = git(root, ['rev-parse', 'HEAD']).trim();
  write(root, 'src/x.mjs', '// changed\n');
  write(root, 'docs/n.md', 'n\n');
  commitAll(root, 'second');
  const dir = junitDir({ 'j.xml': vitestXml('tests/foo.test.ts') });
  const out = path.join(dir, 'l.jsonl');
  const r = cli(root, ['record', '--exit-code', '0', '--source', 'local', '--junit', `${slash(dir)}/j.xml`, '--changed-from', first, '--out', out]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(readJsonl(out)[0].changed.sort(), ['docs/n.md', 'src/x.mjs']);
});

test('C3 record：--out 缺省写 ledgerFile（git 公共目录下）；参数错误退出码 1（缺 --exit-code、没有子命令、退出码不是数字）', async () => {
  const { ledgerFile } = await lib();
  const root = repoWithTests();
  assert.equal(cli(root, ['record', '--source', 'local']).status, 1, '缺 --exit-code');
  assert.equal(cli(root, []).status, 1, '没有子命令');
  assert.equal(cli(root, ['record', '--exit-code', 'abc', '--source', 'local']).status, 1, '退出码不是数字');
  const r = cli(root, ['record', '--exit-code', '0', '--source', 'local']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readJsonl(ledgerFile(root)).length, 1);
});

// ---------- C5 report 命令行 ----------

test('C5 report：读 --ledger，打印概要与分类；有坏行时先打印 跳过 N 行坏行 和行号；空台账 台账里还没有数据', () => {
  const root = repoWithTests();
  const dir = tmpDir('ekit-rep-');
  const file = path.join(dir, 'l.jsonl');
  const now = Date.now();
  const rec = (n, result) => JSON.stringify(entry({ runId: `r${n}`, file: 'tests/a.test.mjs', result, at: new Date(now - n * 1000).toISOString() }));
  fs.writeFileSync(file, [rec(1, 'pass'), 'garbage', rec(2, 'pass')].join('\n') + '\n');
  const r = cli(root, ['report', '--ledger', file]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /跳过 1 行坏行/);
  assert.ok(r.stdout.includes('tests/a.test.mjs'));
  const empty = cli(root, ['report', '--ledger', path.join(dir, 'nope.jsonl')]);
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /台账里还没有数据/);
});

test('C5 report：--since 过滤旧条目；无配置时不算 untriggered，有配置 testGlobs 时列出从未被触发的已跟踪测试', () => {
  const root = repoWithTests();
  const dir = tmpDir('ekit-rep-');
  const file = path.join(dir, 'l.jsonl');
  fs.writeFileSync(file, `${JSON.stringify(entry({ runId: 'r1', file: 'tests/a.test.mjs', at: new Date().toISOString() }))}\n${JSON.stringify(entry({ runId: 'r0', file: 'tests/old.test.mjs', at: new Date(Date.now() - 100 * DAY).toISOString() }))}\n`);
  const since = cli(root, ['report', '--ledger', file, '--since', '7']);
  assert.equal(since.status, 0, since.stderr);
  assert.ok(since.stdout.includes('tests/a.test.mjs') && !since.stdout.includes('tests/old.test.mjs'));
  assert.ok(!cli(root, ['report', '--ledger', file]).stdout.includes('tests/b.test.mjs'), '无配置：不算 untriggered');
  write(root, 'engineering.config.json', JSON.stringify({ profile: 2, layout: { sourceGlobs: ['src/**/*.mjs'], testGlobs: ['tests/**/*.test.mjs'] } }));
  commitAll(root, 'cfg');
  const withCfg = cli(root, ['report', '--ledger', file, '--since', '7']);
  assert.equal(withCfg.status, 0, withCfg.stderr);
  assert.ok(withCfg.stdout.includes('tests/b.test.mjs'), '已跟踪的测试文件从未出现在台账里');
});

const lines = (...es) => `${es.map((e) => JSON.stringify(e)).join('\n')}\n`;

// ---------- 首轮复审回归（H1、H2、M4–M9） ----------

test('M4 report：项目没配 testLayers → 提示 未配置 modules.gate.testLayers', () => {
  const root = repoWithTests();
  write(root, 'engineering.config.json', JSON.stringify({ profile: 2, layout: { sourceGlobs: ['src/**/*.mjs'], testGlobs: ['tests/**/*.test.mjs'] } }));
  commitAll(root, 'cfg');
  const file = path.join(tmpDir('ekit-rep-'), 'l.jsonl');
  fs.writeFileSync(file, lines(entry({ runId: 'r1', at: new Date().toISOString() })));
  const r = cli(root, ['report', '--ledger', file]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('未配置 modules.gate.testLayers'), r.stdout);
});

test('M4 report：已跟踪测试文件同时命中多个层级 → 提示 命中多个层级，列出文件名和实际采用的第一个层', () => {
  const root = repoWithTests();
  const testLayers = [{ name: 'first-layer', paths: ['tests/**'] }, { name: 'second-layer', paths: ['tests/a.*'] }];
  write(root, 'engineering.config.json', JSON.stringify({ profile: 2, modules: { gate: { testLayers } }, layout: { sourceGlobs: ['src/**/*.mjs'], testGlobs: ['tests/**/*.test.mjs'] } }));
  commitAll(root, 'cfg');
  const file = path.join(tmpDir('ekit-rep-'), 'l.jsonl');
  fs.writeFileSync(file, lines(entry({ runId: 'r1', file: 'tests/b.test.mjs', layer: 'first-layer', at: new Date().toISOString() })));
  const r = cli(root, ['report', '--ledger', file]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes('未配置 modules.gate.testLayers'), '配了就不再提示未配置');
  const rows = r.stdout.split('\n');
  const at = rows.findIndex((l) => l.includes('命中多个层级'));
  assert.ok(at >= 0, r.stdout);
  const segment = rows.slice(at, at + 3).join('\n');
  assert.ok(segment.includes('tests/a.test.mjs'), segment);
  assert.ok(segment.includes('first-layer'), '实际采用第一个命中的层');
});

test('M5 报告：时间窗口内没有条目但给了 testFiles → 仍算出 untriggered，formatReport 输出这些文件；整份台账为空且没有 testFiles 仍输出 台账里还没有数据', async () => {
  const { buildReport, formatReport } = await lib();
  const es = [
    entry({ runId: 'o1', file: 'tests/old.test.mjs', at: ago(40) }),
    entry({ runId: 'o2', file: 'tests/mid.test.mjs', at: ago(20) }),
  ];
  const r = buildReport(es, { now: NOW, sinceDays: 7, testFiles: ['tests/old.test.mjs', 'tests/mid.test.mjs', 'tests/never.test.mjs'] });
  assert.deepEqual(names(r.untriggered).sort(), ['tests/never.test.mjs', 'tests/old.test.mjs']);
  const text = formatReport(r);
  assert.ok(text.includes('tests/old.test.mjs') && text.includes('tests/never.test.mjs'), text);
  assert.match(formatReport(buildReport([], { now: NOW })), /台账里还没有数据/);
});

test('M6 JUnit：属性值里出现原始 <，或 & 后不是合法实体 / 数字引用 → ok: false；合法数字引用被解码', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const wrap = (attr) => `<testsuites><testsuite name="s"><testcase name="t" ${attr}/></testsuite></testsuites>`;
  for (const attr of ['classname="a<b"', 'classname="a & b"', 'classname="x&foo;y"', 'classname="x&#xZZ;"', 'classname="x&;"', "classname='x&amp'"]) {
    const r = parseJUnit(wrap(attr), { root });
    assert.equal(r.ok, false, attr);
    assert.ok(typeof r.error === 'string' && r.error.length > 0, attr);
  }
  for (const attr of ['classname="a&lt;b&gt;&amp;&quot;&apos;"', 'classname="&#123;&#x7B;"']) assert.equal(parseJUnit(wrap(attr), { root }).ok, true, attr);
  assert.deepEqual(parseJUnit(wrap('file="tests/&#x61;.test.mjs"'), { root }).files.map((f) => f.file), ['tests/a.test.mjs'], '&#x61; 解码成 a');
  assert.deepEqual(parseJUnit(wrap('file="tests/&#98;.test.mjs"'), { root }).files.map((f) => f.file), ['tests/b.test.mjs'], '&#98; 解码成 b');
  assert.deepEqual(parseJUnit(wrap('file="&#x41;"'), { root }).files.map((f) => f.file), ['A']);
});

test('M7 条目：退出码非 0 且文件级条目都没失败（含全部跳过的文件）→ 补一条命令级 fail', async () => {
  const { buildEntries } = await lib();
  const skipOnly = [{ path: 'r.xml', text: junit(tc('tests/c.test.mjs', '<skipped/>')) }];
  const mixed = [{ path: 'r.xml', text: junit(tc('tests/c.test.mjs', '<skipped/>') + tc('tests/a.test.mjs')) }];
  for (const reports of [skipOnly, mixed]) {
    const out = buildEntries({ ...BASE_ARGS, exitCode: 1, reports });
    const cmd = out.filter((e) => e.file === null);
    assert.equal(cmd.length, 1, JSON.stringify(out));
    assert.deepEqual([cmd[0].result, cmd[0].note], ['fail', '测试命令失败，但报告里没有失败用例']);
  }
  assert.equal(buildEntries({ ...BASE_ARGS, exitCode: 0, reports: skipOnly }).filter((e) => e.file === null).length, 0, '退出码 0 不补');
});

test('M7 条目：所有报告都解析成功但一个用例都没有 → 记一条命令级条目，result 按退出码，note 含 没有用例', async () => {
  const { buildEntries } = await lib();
  const reports = [{ path: 'r.xml', text: '<testsuites></testsuites>' }, { path: 's.xml', text: '<testsuite name="s"></testsuite>' }];
  for (const [exitCode, result] of [[0, 'pass'], [2, 'fail']]) {
    const out = buildEntries({ ...BASE_ARGS, exitCode, reports });
    assert.equal(out.length, 1, JSON.stringify(out));
    assert.deepEqual([out[0].file, out[0].result], [null, result]);
    assert.match(out[0].note, /没有用例/);
  }
});

// ---------- 第 2 轮复审回归（规格第 10 节） ----------

test('R2-2 报告空窗口：台账有历史、窗口内没有记录、没给 testFiles → 不是 empty，windowEmpty 为真，formatReport 第一行是 所选时间窗口内没有测试记录；整份台账为空且没给 testFiles 仍是 台账里还没有数据', async () => {
  const { buildReport, formatReport } = await lib();
  const es = [entry({ runId: 'o1', file: 'tests/old.test.mjs', at: ago(40) })];
  const r = buildReport(es, { now: NOW, sinceDays: 7 });
  assert.notEqual(r.empty, true);
  assert.equal(r.windowEmpty, true);
  const text = formatReport(r);
  assert.match(text.split('\n')[0], /所选时间窗口内没有测试记录/);
  assert.doesNotMatch(text, /台账里还没有数据/);
  const none = buildReport([], { now: NOW });
  assert.equal(none.empty, true);
  assert.match(formatReport(none), /台账里还没有数据/);
});

test('R2-3 JUnit 数字引用：&#X41;（大写 X）、&#1;、&#xFFFE; 判坏；&#9;、&#x41;、&#65;、&#x1F600; 合法并解码', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const wrap = (attr) => `<testsuites><testsuite name="s"><testcase name="t" ${attr}/></testsuite></testsuites>`;
  for (const ref of ['&#X41;', '&#1;', '&#xFFFE;']) {
    const r = parseJUnit(wrap(`classname="x${ref}y"`), { root });
    assert.equal(r.ok, false, ref);
    assert.ok(typeof r.error === 'string' && r.error.length > 0, ref);
  }
  assert.equal(parseJUnit(wrap('classname="a&#9;b"'), { root }).ok, true, '&#9;');
  assert.deepEqual(parseJUnit(wrap('file="&#x41;"'), { root }).files.map((f) => f.file), ['A'], '&#x41;');
  assert.deepEqual(parseJUnit(wrap('file="&#65;"'), { root }).files.map((f) => f.file), ['A'], '&#65;');
  assert.deepEqual(parseJUnit(wrap('file="&#x1F600;"'), { root }).files.map((f) => f.file), ['\u{1F600}'], '&#x1F600;');
});

// ---------- 第 3 轮复审回归 ----------

test('R3-1 追加补换行：末尾没换行先补一个；本来有换行不多空行；空文件与不存在的文件照常写', async () => {
  const { appendEntries, readLedger } = await lib();
  const dir = tmpDir('ekit-r31-');
  // 末尾没有换行
  const noEol = path.join(dir, 'no-eol.jsonl');
  fs.writeFileSync(noEol, JSON.stringify(entry({ runId: 'old' })));
  appendEntries(noEol, [entry({ runId: 'n1' }), entry({ runId: 'n2' })]);
  const a = readLedger(noEol);
  assert.deepEqual(a.bad, []);
  assert.deepEqual(a.entries.map((e) => e.runId), ['old', 'n1', 'n2']);
  // 本来就以换行结尾
  const withEol = path.join(dir, 'with-eol.jsonl');
  fs.writeFileSync(withEol, lines(entry({ runId: 'old' })));
  appendEntries(withEol, [entry({ runId: 'n1' }), entry({ runId: 'n2' })]);
  const b = readLedger(withEol);
  assert.deepEqual(b.bad, []);
  assert.equal(b.entries.length, 3);
  assert.ok(!fs.readFileSync(withEol, 'utf8').includes('\n\n'), '不多出空行');
  // 空文件
  const empty = path.join(dir, 'empty.jsonl');
  fs.writeFileSync(empty, '');
  appendEntries(empty, [entry({ runId: 'n1' })]);
  assert.equal(readLedger(empty).entries.length, 1);
  assert.ok(!fs.readFileSync(empty, 'utf8').startsWith('\n'));
  // 不存在
  const missing = path.join(dir, 'sub', 'missing.jsonl');
  appendEntries(missing, [entry({ runId: 'n1' }), entry({ runId: 'n2' })]);
  const c = readLedger(missing);
  assert.deepEqual(c.bad, []);
  assert.equal(c.entries.length, 2);
});

const BAD_FIELDS = {
  'at 是数组': { at: ['2026-11-27'] },
  'at 不可解析': { at: 'not a date' },
  'source 为 x': { source: 'x' },
  'commit 为 abc': { commit: 'abc' },
  'mode 为 x': { mode: 'x' },
  'layer 为空字符串': { layer: '' },
  'layer 为数字': { layer: 5 },
  'result 为 ok': { result: 'ok' },
  'tests 为 -1': { tests: -1 },
  'changed 为字符串': { changed: 'a' },
  'note 为数字': { note: 7 },
};

test('R3-2 读台账按字段校验：字段不合格的行计入 bad（行号正确）、不进 entries；合格行照常读出；entryProblem 合格返回 null', async () => {
  const { readLedger, entryProblem } = await lib();
  const file = path.join(tmpDir('ekit-r32-'), 'l.jsonl');
  const rows = [JSON.stringify(entry({ runId: 'good-1' }))];
  const badLines = [];
  for (const [label, patch] of Object.entries(BAD_FIELDS)) {
    rows.push(JSON.stringify(entry({ runId: 'x', ...patch })));
    badLines.push([rows.length, label]);
  }
  rows.push('[1]');
  badLines.push([rows.length, '整行是数组']);
  rows.push(JSON.stringify(entry({ runId: 'good-2' })));
  fs.writeFileSync(file, rows.join('\n') + '\n');
  const r = readLedger(file);
  assert.deepEqual(r.bad, badLines.map(([n]) => n), badLines.map(([, l]) => l).join('、'));
  assert.deepEqual(r.entries.map((e) => e.runId), ['good-1', 'good-2']);
  assert.equal(entryProblem(entry()), null);
  for (const [label, patch] of Object.entries(BAD_FIELDS)) {
    const p = entryProblem(entry(patch));
    assert.ok(typeof p === 'string' && p.length > 0, label);
  }
  const arr = entryProblem([1]);
  assert.ok(typeof arr === 'string' && arr.length > 0, '数组');
});

test('R3-2 report 命令：台账含字段不合格的行 → 不抛错、退出码 0、先打印 跳过 N 行坏行', () => {
  const root = repoWithTests();
  const file = path.join(tmpDir('ekit-r32-'), 'l.jsonl');
  const at = new Date().toISOString();
  fs.writeFileSync(file, [
    JSON.stringify(entry({ runId: 'ok', at })),
    JSON.stringify(entry({ runId: 'b1', at, source: 'x' })),
    JSON.stringify(entry({ runId: 'b2', at, tests: -1 })),
    '[1]',
  ].join('\n') + '\n');
  const r = cli(root, ['report', '--ledger', file]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /跳过 3 行坏行/);
  assert.ok(r.stdout.trimStart().startsWith('跳过 3 行坏行'), '坏行提示在最前');
});

test('R3-3 JUnit 正文与 CDATA：未转义的 &、正文或属性或 CDATA 里的控制字符判坏；合法实体与 CDATA 里的 & < 合法', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const doc = (body, attr = '') => `<testsuites><testsuite name="s"><testcase name="t" file="tests/a.test.mjs"${attr}>${body}</testcase></testsuite></testsuites>`;
  const badCases = {
    '正文里未转义的 &': doc('<failure>a & b</failure>'),
    '正文里的控制字符': doc('<failure>a\u0001b</failure>'),
    '属性里的控制字符': doc('', ' classname="a\u0001b"'),
    'CDATA 里的控制字符': doc('<failure><![CDATA[a\u0001b]]></failure>'),
  };
  for (const [label, xml] of Object.entries(badCases)) {
    const r = parseJUnit(xml, { root });
    assert.equal(r.ok, false, label);
    assert.ok(typeof r.error === 'string' && r.error.length > 0, label);
  }
  const goodCases = {
    '合法实体': doc('<failure>&lt; &amp; &#65;</failure>'),
    'CDATA 里的 & 和 <': doc('<failure><![CDATA[a & b < c]]></failure>'),
  };
  for (const [label, xml] of Object.entries(goodCases)) {
    const r = parseJUnit(xml, { root });
    assert.equal(r.ok, true, `${label}：${JSON.stringify(r)}`);
    assert.equal(r.files.length, 1, label);
    assert.deepEqual([r.files[0].file, r.files[0].tests, r.files[0].failures], ['tests/a.test.mjs', 1, 1], label);
  }
});

test('R3-4 report 提示：没配 testReports → 提示 未配置 modules.gate.testReports；配了就不出现', () => {
  const at = new Date().toISOString();
  const run = (gate) => {
    const root = repoWithTests();
    write(root, 'engineering.config.json', JSON.stringify({ profile: 2, modules: { gate }, layout: { sourceGlobs: ['src/**/*.mjs'], testGlobs: ['tests/**/*.test.mjs'] } }));
    commitAll(root, 'cfg');
    const file = path.join(tmpDir('ekit-rep-'), 'l.jsonl');
    fs.writeFileSync(file, lines(entry({ runId: 'r1', at })));
    const r = cli(root, ['report', '--ledger', file]);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  assert.ok(run({}).includes('未配置 modules.gate.testReports'));
  assert.ok(!run({ testReports: ['reports/*.xml'] }).includes('未配置 modules.gate.testReports'));
});

// ---------- 第 4 轮复审回归 ----------

test('R4-1 读取不越界：配置的 testReports 匹配到指向仓库外的符号链接时不读，按未找到报告记；显式 --junit 给仓库外绝对路径仍能读', (t) => {
  const root = repoWithTests();
  write(root, 'engineering.config.json', JSON.stringify({ profile: 2, modules: { gate: { testReports: ['reports/*.xml'] } }, layout: { sourceGlobs: ['src/**/*.mjs'], testGlobs: ['tests/**/*.test.mjs'] } }));
  commitAll(root, 'cfg');
  const outside = junitDir({ 'outside.xml': vitestXml('tests/foo.test.ts') });
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  try {
    fs.symlinkSync(path.join(outside, 'outside.xml'), path.join(root, 'reports', 'link.xml'), 'file');
  } catch (error) {
    t.skip(`此平台建不了符号链接：${error.code}`);
    return;
  }
  const out = path.join(tmpDir('ekit-r41-'), 'l.jsonl');
  const r = cli(root, ['record', '--exit-code', '1', '--source', 'local', '--out', out]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const es = readJsonl(out);
  assert.equal(es.length, 1, JSON.stringify(es));
  assert.deepEqual([es[0].file, es[0].result, es[0].note], [null, 'fail', '未找到 JUnit 报告']);
  const out2 = path.join(tmpDir('ekit-r41-'), 'l.jsonl');
  const r2 = cli(root, ['record', '--exit-code', '1', '--source', 'local', '--junit', `${slash(outside)}/outside.xml`, '--out', out2]);
  assert.equal(r2.status, 0, r2.stderr + r2.stdout);
  assert.deepEqual(readJsonl(out2).map((e) => e.file), ['tests/foo.test.ts'], '显式 --junit 照旧可读仓库外的报告');
});

test('R4-2 报告读不出不中止整批：读不出的那份记一条命令级条目（note 含 读不出），正常的照常出文件级条目', async () => {
  const { buildEntries } = await lib();
  const reports = [{ path: 'bad.xml', error: 'EACCES' }, { path: 'ok.xml', text: junit(tc('tests/a.test.mjs')) }];
  const out = buildEntries({ ...BASE_ARGS, reports });
  const files = out.filter((e) => e.file !== null);
  assert.deepEqual(files.map((e) => [e.file, e.result]), [['tests/a.test.mjs', 'pass']]);
  const cmd = out.filter((e) => e.file === null);
  assert.equal(cmd.length, 1, JSON.stringify(out));
  assert.match(cmd[0].note, /读不出/);
});

test('R4-3 JUnit XML 注释与 ]]>：注释里的 --、注释或处理指令里的控制字符、正文里的 ]]> 判坏；正常注释与 CDATA 里的 ]] 不受影响', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const doc = (body, head = '') => `<?xml version="1.0"?>${head}<testsuites><testsuite name="s"><testcase name="t" file="tests/a.test.mjs">${body}</testcase></testsuite></testsuites>`;
  const badCases = {
    '注释里含 --': doc('', '<!-- a -- b -->'),
    '注释里含控制字符': doc('', '<!-- a\u0001b -->'),
    '处理指令里含控制字符': doc('', '<?xml-stylesheet a\u0001b?>'),
    '正文里出现 ]]>': doc('<failure>a ]]> b</failure>'),
  };
  for (const [label, xml] of Object.entries(badCases)) {
    const r = parseJUnit(xml, { root });
    assert.equal(r.ok, false, label);
    assert.ok(typeof r.error === 'string' && r.error.length > 0, label);
  }
  const goodCases = {
    '正常注释': doc('', '<!-- a - b -->'),
    'CDATA 里的 ]]': doc('<failure><![CDATA[a ]] b]]></failure>'),
  };
  for (const [label, xml] of Object.entries(goodCases)) {
    const r = parseJUnit(xml, { root });
    assert.equal(r.ok, true, `${label}：${JSON.stringify(r)}`);
    assert.deepEqual(r.files.map((f) => f.file), ['tests/a.test.mjs'], label);
  }
});

test('R4-4 写入前守住格式：--run-id 为空串退出码 1 且不写台账；耗时累加后不可表示的 JUnit 判坏', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const out = path.join(tmpDir('ekit-r44-'), 'l.jsonl');
  const r = cli(root, ['record', '--exit-code', '0', '--source', 'local', '--run-id', '', '--out', out]);
  assert.equal(r.status, 1, r.stderr + r.stdout);
  assert.equal(fs.existsSync(out), false, '参数不合格不写台账');
  const xml = '<testsuites><testsuite name="s"><testcase name="a" file="tests/a.test.mjs" time="1e308"/><testcase name="b" file="tests/a.test.mjs" time="1e308"/></testsuite></testsuites>';
  const p = parseJUnit(xml, { root });
  assert.equal(p.ok, false, JSON.stringify(p));
  assert.ok(typeof p.error === 'string' && p.error.length > 0);
});

test('R4-8 显式 --out 也加锁：两次 record 写同一个末尾没有换行的文件，条数正确、没有坏行', async () => {
  const { readLedger } = await lib();
  const root = repoWithTests();
  const out = path.join(tmpDir('ekit-r48-'), 'l.jsonl');
  fs.writeFileSync(out, JSON.stringify(entry({ runId: 'old' })));
  for (const code of ['0', '1']) {
    const r = cli(root, ['record', '--exit-code', code, '--source', 'local', '--out', out]);
    assert.equal(r.status, 0, r.stderr + r.stdout);
  }
  const got = readLedger(out);
  assert.deepEqual(got.bad, []);
  assert.equal(got.entries.length, 3);
});

test('R4-9 真实 node:test 的 JUnit 输出：两个文件各一条文件级条目，file 为仓库相对路径，结果分别是 pass 和 fail，计数正确', (t) => {
  const root = tmpRepo();
  write(root, 'tests/pass.test.mjs', "import { test } from 'node:test';\ntest('a', () => {});\ntest('b', () => {});\n");
  write(root, 'tests/fail.test.mjs', "import { test } from 'node:test';\ntest('c', () => {});\ntest('d', () => { throw new Error('boom'); });\n");
  commitAll(root, 'base');
  const dir = tmpDir('ekit-r49-');
  const report = path.join(dir, 'junit.xml');
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=junit', `--test-reporter-destination=${report}`, 'tests/pass.test.mjs', 'tests/fail.test.mjs'], { cwd: root, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined } });
  if (!fs.existsSync(report)) {
    t.skip(`此 Node 版本没生成 JUnit 报告：${run.stderr}`);
    return;
  }
  assert.notEqual(run.status, 0, '有一条失败，node --test 退出码非 0');
  const out = path.join(dir, 'ledger.jsonl');
  const r = cli(root, ['record', '--junit', slash(report), '--exit-code', String(run.status), '--source', 'local', '--out', out]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  const es = readJsonl(out).filter((e) => e.file !== null);
  const by = Object.fromEntries(es.map((e) => [e.file, e]));
  assert.deepEqual(Object.keys(by).sort(), ['tests/fail.test.mjs', 'tests/pass.test.mjs'], JSON.stringify(es));
  assert.equal(es.length, 2, '每个文件一条');
  assert.deepEqual([by['tests/pass.test.mjs'].result, by['tests/pass.test.mjs'].tests, by['tests/pass.test.mjs'].failures], ['pass', 2, 0]);
  assert.deepEqual([by['tests/fail.test.mjs'].result, by['tests/fail.test.mjs'].tests, by['tests/fail.test.mjs'].failures], ['fail', 2, 1]);
});

// ---------- 0.11.0 复审问题的回归（dsh 同步 0.7.0 时 Codex 复审查出） ----------

test('F1 未归属文件的失败用例不会在报告里消失：report 单列未归属的通过、失败、跳过，formatReport 写出来', async () => {
  const { buildEntries, buildReport, formatReport } = await lib();
  const root = repoWithTests();
  const xml = '<testsuites><testsuite name="s"><testcase name="t" classname="nowhere"><failure message="x"/></testcase><testcase name="u" classname="nowhere"/></testsuite></testsuites>';
  const entries = buildEntries({ ...BASE_ARGS, root, exitCode: 1, reports: [{ path: 'r.xml', text: xml }] });
  assert.equal(entries.every((e) => e.file !== null), true, '失败已计入未知文件，不再补命令级记录');
  const report = buildReport(entries, { now: Date.parse(NOW) });
  assert.equal(report.unattributed.count, 1);
  assert.equal(report.unattributed.fail, 1);
  assert.equal(report.unattributed.pass, 0);
  assert.match(formatReport(report), /未归属文件的记录 1 条（通过 0、失败 1、跳过 0）/);
  assert.equal(buildReport([entry()], { now: Date.parse(NOW) }).unattributed.count, 0);
  assert.doesNotMatch(formatReport(buildReport([entry()], { now: Date.parse(NOW) })), /未归属/, '没有未归属记录时不加这一行');
});

test('F2 台账锁按实际目标文件取名：经目录链接（Windows 用目录联接）访问同一个文件是同一把锁，被占用的锁挡得住别名路径的写入', async () => {
  const { ledgerLockName, recordTests, metricsConfig } = await lib();
  const { withLock } = await import('../gate/lib.mjs');
  const root = repoWithTests();
  const dir = tmpDir('ekit-f2-');
  const folder = path.join(dir, 'folder');
  const alias = path.join(dir, 'alias');
  fs.mkdirSync(folder);
  fs.symlinkSync(folder, alias, 'junction');
  const real = path.join(folder, 'ledger.jsonl');
  fs.writeFileSync(real, JSON.stringify(entry({ runId: 'old' })));
  const viaAlias = path.join(alias, 'ledger.jsonl');
  assert.equal(ledgerLockName(viaAlias), ledgerLockName(real));
  assert.equal(ledgerLockName(path.join(alias, 'new.jsonl')), ledgerLockName(path.join(folder, 'new.jsonl')), '文件还不存在时同样解析上级目录');
  assert.notEqual(ledgerLockName(real), ledgerLockName(path.join(folder, 'other.jsonl')));
  const config = metricsConfig(root);
  assert.throws(() => withLock(root, ledgerLockName(real), () => recordTests({ root, config, patterns: [], exitCode: 0, out: viaAlias })), /被占用/);
});

test('F3 readReports 读的就是检查过的那个文件：检查之后、打开之前报告目录被换成指向仓库外的链接，不读仓库外的内容', async () => {
  const { readReports } = await lib();
  const root = repoWithTests();
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  write(root, 'reports/a.xml', junit(tc('tests/a.test.mjs')));
  const outside = junitDir({ 'a.xml': '<!-- OUTSIDE-MARKER --><testsuites/>' });
  const realOpen = fs.openSync;
  const realRead = fs.readFileSync;
  let swapped = false;
  const swap = (p) => {
    if (swapped || typeof p !== 'string' || !p.endsWith('a.xml')) return;
    swapped = true;
    fs.renameSync(path.join(root, 'reports'), path.join(root, 'reports-old'));
    fs.symlinkSync(outside, path.join(root, 'reports'), 'junction');
  };
  let out;
  fs.openSync = (p, ...rest) => { swap(p); return realOpen(p, ...rest); };
  fs.readFileSync = (p, ...rest) => { swap(p); return realRead(p, ...rest); };
  try { out = readReports(root, ['reports/*.xml'], -Infinity, { confine: true }); } finally { fs.openSync = realOpen; fs.readFileSync = realRead; }
  assert.ok(swapped, '测试确实在检查与打开之间换了路径');
  assert.ok(!out.some((r) => String(r.text ?? '').includes('OUTSIDE-MARKER')), JSON.stringify(out));
});

test('F4 单个报告读元数据出错不放弃整批：出错的那份单列为读不出，正常的照常读', async () => {
  const { readReports, buildEntries } = await lib();
  const root = repoWithTests();
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  write(root, 'reports/ok.xml', junit(tc('tests/a.test.mjs')));
  const out = readReports(root, ['reports/ok.xml', 'reports/bad\0name.xml'], -Infinity, { confine: true });
  assert.ok(out.some((r) => r.path.endsWith('ok.xml') && r.text), JSON.stringify(out));
  const bad = out.find((r) => r.path.includes('bad'));
  assert.ok(bad?.error, '出错的候选单列为 { path, error }：' + JSON.stringify(out));
  const entries = buildEntries({ ...BASE_ARGS, root, reports: out });
  assert.deepEqual(entries.filter((e) => e.file !== null).map((e) => e.file), ['tests/a.test.mjs']);
  assert.ok(entries.some((e) => e.file === null && /读不出/.test(e.note)));
});

test('F5 record --commit 接受 40 位和 64 位提交号，其他长度和非十六进制拒绝', () => {
  const root = repoWithTests();
  const out = path.join(tmpDir('ekit-f5-'), 'l.jsonl');
  const sha64 = 'e'.repeat(64);
  const ok = cli(root, ['record', '--exit-code', '0', '--commit', sha64, '--out', out]);
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  assert.equal(readJsonl(out)[0].commit, sha64);
  for (const bad of ['e'.repeat(41), 'e'.repeat(63), 'g'.repeat(40)]) {
    const r = cli(root, ['record', '--exit-code', '0', '--commit', bad, '--out', out]);
    assert.equal(r.status, 1, bad);
    assert.match(r.stderr, /--commit/);
  }
});

test('F6 pytest 类方法用例（classname 含测试类名、没有 file 属性）归到模块文件，不落入未知文件', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  const r = parseJUnit(pytestXml('tests.test_a.TestA'), { root });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.files.map((f) => f.file), ['tests/test_a.py']);
  assert.deepEqual(parseJUnit(pytestXml('tests.test_missing.TestA'), { root }).files.map((f) => f.file), ['（未知文件）']);
});

// ---------- 0.11.0 复审问题的回归：第 1 轮复审 ----------

test('F13 readReports 打开之后、核对之前报告目录被换成指向仓库外的链接：不读仓库外的内容', async () => {
  const { readReports } = await lib();
  const root = repoWithTests();
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  write(root, 'reports/a.xml', junit(tc('tests/a.test.mjs')));
  const outside = junitDir({ 'a.xml': '<!-- OUTSIDE-MARKER --><testsuites/>' });
  const realFstat = fs.fstatSync;
  let swapped = false;
  // 打开的是仓库里的报告；第一次对描述符取状态时把目录换成链接，再让核对去看换过之后的路径
  fs.fstatSync = (fd, ...rest) => {
    const stat = realFstat(fd, ...rest);
    if (!swapped) {
      swapped = true;
      fs.renameSync(path.join(root, 'reports'), path.join(root, 'reports-old'));
      fs.symlinkSync(outside, path.join(root, 'reports'), 'junction');
    }
    return stat;
  };
  let out;
  try { out = readReports(root, ['reports/*.xml'], -Infinity, { confine: true }); } finally { fs.fstatSync = realFstat; }
  assert.ok(swapped);
  assert.ok(!out.some((r) => String(r.text ?? '').includes('OUTSIDE-MARKER')), JSON.stringify(out));
});

test('F14 ledgerLockName：文件本身是指向尚不存在目标的符号链接时，锁名按链接的目标算', async (t) => {
  const { ledgerLockName } = await lib();
  const dir = tmpDir('ekit-f14-');
  const real = path.join(dir, 'target.jsonl');
  const link = path.join(dir, 'alias.jsonl');
  try {
    fs.symlinkSync(real, link, 'file');
  } catch (error) {
    t.skip(`此平台建不了符号链接：${error.code}`);
    return;
  }
  assert.equal(fs.existsSync(real), false);
  assert.equal(ledgerLockName(link), ledgerLockName(real));
});

test('F15 pytest 类名只按“整串”或“去掉末尾类名段”两种写法找模块：真实模块不存在时，不因较短的前缀恰好是别的 Python 文件而记到它头上', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  write(root, 'tests.py', '# 与模块无关的同名前缀文件\n');
  commitAll(root, 'prefix file');
  assert.deepEqual(parseJUnit(pytestXml('tests.test_missing.TestA'), { root }).files.map((f) => f.file), ['（未知文件）']);
  assert.deepEqual(parseJUnit(pytestXml('tests.test_a.TestA.TestInner'), { root }).files.map((f) => f.file), ['tests/test_a.py'], '嵌套类也能去掉');
});

test('F16 readReports 候选在检查后变成没有写入端的管道：不阻塞，同批正常报告照常返回', { skip: process.platform === 'win32' && '没有 FIFO' }, () => {
  const root = repoWithTests();
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  write(root, 'reports/a.xml', junit(tc('tests/a.test.mjs')));
  write(root, 'reports/b.xml', junit(tc('tests/b.test.mjs')));
  const mod = new URL('../gate/test-ledger.mjs', import.meta.url).href;
  const script = path.join(tmpDir('ekit-f16-'), 'fifo.mjs');
  fs.writeFileSync(script, [
    "import fs from 'node:fs';",
    "import { spawnSync } from 'node:child_process';",
    'import { readReports } from ' + JSON.stringify(mod) + ';',
    'const open = fs.openSync;',
    'let swapped = false;',
    "fs.openSync = (p, ...rest) => {",
    "  if (!swapped && String(p).endsWith('a.xml')) {",
    '    fs.rmSync(p);',
    "    const made = spawnSync('mkfifo', [p]);",
    "    if (made.status !== 0 || !fs.statSync(p).isFIFO()) { console.log(JSON.stringify({ error: 'mkfifo 没有创建出管道' })); process.exit(2); }",
    '    swapped = true;',
    '  }',
    '  return open(p, ...rest);',
    '};',
    "const out = readReports(process.argv[2], ['reports/*.xml'], -Infinity, { confine: true });",
    'console.log(JSON.stringify({ swapped, files: out.filter((r) => r.text).map((r) => r.path) }));',
  ].join('\n'));
  const r = spawnSync(process.execPath, [script, root], { encoding: 'utf8', timeout: 20000 });
  assert.equal(r.status, 0, `卡住或出错：${r.error?.message ?? r.stderr}`);
  const got = JSON.parse(r.stdout);
  assert.ok(got.swapped);
  assert.deepEqual(got.files.map((p) => path.basename(p)), ['b.xml']);
});

// ---------- 0.11.0 复审问题的回归：第 2 轮复审 ----------

test('F19 配置来源的报告路径在词法上越出仓库（../ 开头）：不探测也不读，同批仓库内的报告照常返回', async () => {
  const { readReports } = await lib();
  const root = repoWithTests();
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  write(root, 'reports/a.xml', junit(tc('tests/a.test.mjs')));
  const outside = junitDir({ 'o.xml': '<!-- OUTSIDE-MARKER --><testsuites/>' });
  const escaping = slash(path.relative(root, path.join(outside, 'o.xml')));
  assert.ok(escaping.startsWith('..'), escaping);
  const out = readReports(root, [escaping, 'reports/a.xml'], -Infinity, { confine: true });
  assert.deepEqual(out.map((r) => path.basename(r.path)), ['a.xml'], JSON.stringify(out));
  assert.ok(!out.some((r) => String(r.text ?? '').includes('OUTSIDE-MARKER')));
  const explicit = readReports(root, [path.join(outside, 'o.xml')], -Infinity, { confine: false });
  assert.ok(explicit[0]?.text.includes('OUTSIDE-MARKER'), '显式 --junit 照旧可读仓库外');
});

test('F20 ledgerLockName：目录别名下指向尚不存在目标的相对链接，按别名解析之后的目录起算', async (t) => {
  const { ledgerLockName } = await lib();
  const dir = tmpDir('ekit-f20-');
  const sub = path.join(dir, 'real', 'sub');
  fs.mkdirSync(sub, { recursive: true });
  const alias = path.join(dir, 'alias');
  fs.symlinkSync(sub, alias, 'junction');
  const link = path.join(alias, 'link.jsonl');
  try {
    fs.symlinkSync(path.join('..', 'target.jsonl'), link, 'file');
  } catch (error) {
    t.skip(`此平台建不了符号链接：${error.code}`);
    return;
  }
  assert.equal(ledgerLockName(link), ledgerLockName(path.join(dir, 'real', 'target.jsonl')));
});

test('F21 报告基线：读不出基线时 collectReports 不猜归属，降级为读不出的记录；原地改写并还原修改时间的报告仍被认作改过', async () => {
  const { snapshotReports, collectReports, readReports, buildEntries } = await lib();
  const root = repoWithTests();
  const degraded = collectReports(root, { testReports: ['reports/*.xml'] }, null);
  assert.equal(degraded.length, 1);
  assert.ok(degraded[0].error);
  assert.ok(buildEntries({ ...BASE_ARGS, root, exitCode: 1, reports: degraded }).every((e) => e.file === null), '台账记命令级');
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  const report = path.join(root, 'reports', 'a.xml');
  const xml = junit(tc('tests/a.test.mjs'));
  fs.writeFileSync(report, xml);
  // 修改时间先定成可无损往返的整秒，再取基线：后面还原时才能确保 mtimeNs 完全相同
  fs.utimesSync(report, 1700000000, 1700000000);
  const marks = snapshotReports(root, ['reports/*.xml']);
  assert.equal(readReports(root, ['reports/*.xml'], -Infinity, { confine: true, before: marks }).length, 0, '没改过的不收');
  const old = fs.statSync(report, { bigint: true });
  await new Promise((r) => setTimeout(r, 30));
  fs.writeFileSync(report, xml.replace('t"', 'u"'));
  fs.utimesSync(report, 1700000000, 1700000000);
  const now = fs.statSync(report, { bigint: true });
  assert.deepEqual([now.mtimeNs, now.size, now.ino], [old.mtimeNs, old.size, old.ino], '修改时间、大小、编号都与基线相同');
  assert.notEqual(now.ctimeNs, old.ctimeNs, '状态变更时间变了');
  assert.equal(readReports(root, ['reports/*.xml'], -Infinity, { confine: true, before: marks }).length, 1, '同大小、同修改时间的原地改写也被认出');
});

test('F22 pytest 模块段首字母大写：只剥 Test 开头的类名段，别的大写段不被当成类名裁掉', async () => {
  const { parseJUnit } = await lib();
  const root = repoWithTests();
  write(root, 'tests.py', '# 无关的同名前缀文件\n');
  commitAll(root, 'prefix');
  assert.deepEqual(parseJUnit(pytestXml('tests.Support.Helper'), { root }).files.map((f) => f.file), ['（未知文件）']);
  assert.deepEqual(parseJUnit(pytestXml('tests.Support.TestA'), { root }).files.map((f) => f.file), ['（未知文件）'], 'tests/Support.py 不存在就不再往前截到 tests.py');
  // 模块段本身以 Test 开头：从最长的模块路径起逐个边界验证，真实模块优先于更短的无关前缀
  write(root, 'tests/TestSupport.py', '# 真实模块\n');
  commitAll(root, 'module named like a class');
  assert.deepEqual(parseJUnit(pytestXml('tests.TestSupport.TestA'), { root }).files.map((f) => f.file), ['tests/TestSupport.py']);
});

test('F24 报告快照与采集共用越界边界：词法越界的候选不探测；单个候选读状态出错只单列它，同批合法报告仍归属', async () => {
  const { snapshotConfiguredReports, collectReports, buildEntries } = await lib();
  const root = repoWithTests();
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  const outside = junitDir({ 'o.xml': '<testsuites/>' });
  const escaping = slash(path.relative(root, path.join(outside, 'o.xml')));
  const config = { testReports: [escaping, 'reports/bad' + String.fromCharCode(0) + '.xml', 'reports/*.xml'] };
  const realStat = fs.statSync;
  const probed = [];
  fs.statSync = (p, ...rest) => { probed.push(String(p)); return realStat(p, ...rest); };
  let before;
  try { before = snapshotConfiguredReports(root, config); } finally { fs.statSync = realStat; }
  assert.ok(!probed.some((p) => p.includes('o.xml')), '越界候选不探测：' + probed.join('|'));
  write(root, 'reports/a.xml', junit(tc('tests/a.test.mjs')));
  const reports = collectReports(root, config, before);
  assert.ok(reports.some((r) => r.path.endsWith('a.xml') && r.text), JSON.stringify(reports));
  const unknown = reports.find((r) => r.path.includes('bad'));
  assert.ok(unknown?.error, '读不出基线的那一个单列：' + JSON.stringify(reports));
  const entries = buildEntries({ ...BASE_ARGS, root, reports });
  assert.deepEqual(entries.filter((e) => e.file !== null).map((e) => e.file), ['tests/a.test.mjs'], '合法报告仍是文件级');
});

// ---------- 0.11.0 复审问题的回归：一致性审 ----------

test('F25 目录名以两个点开头（..reports）是合法的仓库内路径：不被当成越界；真正的 ../ 仍被排除', async () => {
  const { readReports, snapshotReports } = await lib();
  const root = repoWithTests();
  fs.mkdirSync(path.join(root, '..reports'), { recursive: true });
  write(root, '..reports/a.xml', junit(tc('tests/a.test.mjs')));
  const marks = snapshotReports(root, ['..reports/a.xml'], { confine: true });
  assert.equal(marks.size, 1, '快照认它在仓库内');
  const out = readReports(root, ['..reports/a.xml'], -Infinity, { confine: true });
  assert.deepEqual(out.map((r) => path.basename(r.path)), ['a.xml'], JSON.stringify(out));
});

test('F26 配置来源的 glob 在词法上越出仓库（../ 或绝对路径）：不交给 glob 枚举；显式 --junit（不限范围）照旧枚举', async () => {
  const { readReports, snapshotReports } = await lib();
  const root = repoWithTests();
  fs.mkdirSync(path.join(root, 'reports'), { recursive: true });
  write(root, 'reports/a.xml', junit(tc('tests/a.test.mjs')));
  const outside = junitDir({ 'o.xml': '<testsuites/>' });
  const patterns = ['../*/o.xml', slash(outside) + '/*.xml', 'reports/*.xml'];
  const realGlob = fs.globSync;
  const seen = [];
  fs.globSync = (pattern, ...rest) => { seen.push(String(pattern)); return realGlob(pattern, ...rest); };
  let out;
  try {
    snapshotReports(root, patterns, { confine: true });
    out = readReports(root, patterns, -Infinity, { confine: true });
  } finally { fs.globSync = realGlob; }
  assert.ok(seen.length > 0 && seen.every((p) => p === 'reports/*.xml'), '只有仓库内的模式被枚举：' + seen.join('|'));
  assert.deepEqual(out.map((r) => path.basename(r.path)), ['a.xml']);
  const explicit = readReports(root, [slash(outside) + '/*.xml'], -Infinity, { confine: false });
  assert.equal(explicit.length, 1, '显式 --junit 照旧枚举仓库外');
});

test('F27 台账锁名：POSIX 上目录链接后接 .. 回到链接目标的上级，按文件系统次序解析（Windows 按文字折叠，另行用例覆盖）', { skip: process.platform === 'win32' && 'Windows 按文字折叠 ..' }, async () => {
  const { ledgerLockName } = await lib();
  const dir = tmpDir('ekit-f27-');
  const sub = path.join(dir, 'real', 'sub');
  fs.mkdirSync(sub, { recursive: true });
  fs.symlinkSync(sub, path.join(dir, 'alias'), 'dir');
  // 用字符串拼接：path.join 会按文字折叠掉 ..
  const viaAlias = dir + '/alias/../x.jsonl';
  assert.equal(ledgerLockName(viaAlias), ledgerLockName(path.join(dir, 'real', 'x.jsonl')));
  assert.notEqual(ledgerLockName(viaAlias), ledgerLockName(path.join(dir, 'x.jsonl')), '不是按文字折叠成 dir/x.jsonl');
  // 悬空链接的目标字符串里含“目录链接 + ..”
  fs.symlinkSync('alias/../y.jsonl', path.join(dir, 'link.jsonl'), 'file');
  assert.equal(ledgerLockName(path.join(dir, 'link.jsonl')), ledgerLockName(path.join(dir, 'real', 'y.jsonl')));
});

test('recordTests 的 --out 在 POSIX 下经目录链接后接 .. 写入语义目标且不创建词法折叠文件', { skip: process.platform === 'win32' && 'Windows 按文字折叠 ..' }, async (t) => {
  const { ledgerLockName, metricsConfig, readLedger, recordTests } = await lib();
  const { withLock } = await import('../gate/lib.mjs');
  const root = repoWithTests();
  const dir = tmpDir('ekit-out-symlink-');
  const sub = path.join(dir, 'real', 'sub');
  fs.mkdirSync(sub, { recursive: true });
  try {
    fs.symlinkSync(sub, path.join(dir, 'alias'), 'dir');
  } catch (error) {
    t.skip(`此平台建不了符号链接：${error.code}`);
    return;
  }
  const viaAlias = dir + '/alias/../ledger.jsonl';
  const semantic = path.join(dir, 'real', 'ledger.jsonl');
  const lexical = path.join(dir, 'ledger.jsonl');
  const config = metricsConfig(root);
  assert.throws(
    () => withLock(root, ledgerLockName(semantic), () => recordTests({ root, config, patterns: [], exitCode: 0, out: viaAlias })),
    /被占用/,
  );
  recordTests({ root, config, patterns: [], exitCode: 0, out: viaAlias });
  const r = cli(root, ['record', '--exit-code', '0', '--source', 'local', '--out', viaAlias]);
  assert.equal(r.status, 0, r.stderr + r.stdout);
  assert.equal(fs.existsSync(semantic), true, '应写入符号链接解析后的语义目标');
  assert.equal(readLedger(semantic).entries.length, 2);
  assert.equal(fs.existsSync(lexical), false, '词法折叠得到的文件不应被创建');
});
