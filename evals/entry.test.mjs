// 综合插件入口技能的检查。
// 业务含义：入口是用户唯一接触的部分。三档路线（L1 / L2 / L3）与套件维护步骤必须齐全，目标、原则、工具、过关证据四栏完整；
// 每一步写的工具必须是插件里真实存在的文件、子代理或脚本，不能指向不存在的部件；lite/strict 双模式引用自洽。
// 运行：在仓库根目录 node --test evals/entry.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULTS } from '../components/engineering-kit/kit/gate/config.mjs';
import { ENTRY_SKILL, PLUGIN_DIR, ROOT } from '../tools/build-plugin.mjs';

const PLUGIN = path.join(ROOT, PLUGIN_DIR);
const ENTRY_DIR = `skills/${ENTRY_SKILL}`;
const REFS = ['process', 'planning', 'build', 'self-review', 'review', 'strict-review', 'debugging'];
const CORE_REFS = ['process', 'planning', 'build', 'self-review', 'review', 'debugging'];
/** 插件内的相对路径是否存在。 */
const has = (rel) => fs.existsSync(path.join(PLUGIN, rel));
const read = (rel) => fs.readFileSync(path.join(PLUGIN, rel), 'utf8').replace(/\r\n/g, '\n');
const ENTRY = read(`${ENTRY_DIR}/SKILL.md`);

/** 入口核心步骤清单（按三档轻量化路线组织）。 */
export const STEPS = {
  '0. 恢复现场': ['恢复现场'],
  '2. L3 新产品与高危设计': ['需求 PRD', '原型与走查（按需）', '架构与开发方案', '装工程底座与配闸门'],
  '3. L2 常规功能': ['探索与澄清', '精简契约与方案确认', '开工建分支'],
  '4. 共用交付段': ['任务拆解（较复杂时）', '逐片 TDD 开发', '自查与测试/CI', '独立复审', '合并与收工', '验收与发布（获授权时）'],
  '5. 修 bug': ['复现与定位根因', '失败测试与最小修复', '自查、复审与合并'],
};

const COLUMNS = ['步骤', '目标', '原则', '工具', '过关证据'];

/** 把入口按二级标题切成节，取出每节里表头为“步骤、目标、原则、工具、过关证据”的表格行。 */
export function stepRows(text) {
  const out = new Map();
  for (const section of text.split(/^## /m).slice(1)) {
    const title = section.split('\n')[0].trim();
    const lines = section.split('\n');
    const head = lines.findIndex((l) => l.replace(/\s/g, '') === `|${COLUMNS.join('|')}|`);
    if (head < 0) continue;
    const rows = [];
    for (const line of lines.slice(head + 2)) {
      if (!line.startsWith('|')) break;
      rows.push(line.slice(1, line.lastIndexOf('|')).split('|').map((c) => c.trim()));
    }
    out.set(title, rows);
  }
  return out;
}

/**
 * 一段文字里“能在插件里核对”的工具引用，返回 [{ ref, target }]，target 是它在插件里应当存在的相对路径。
 */
export function toolRefs(text) {
  const refs = [];
  for (const m of text.matchAll(/\]\(([^)\s#]+)(#[^)\s]*)?\)/g)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(m[1])) continue;
    refs.push({ ref: m[1], target: path.posix.normalize(path.posix.join(ENTRY_DIR, m[1])) });
  }
  for (const m of text.matchAll(/product-dev:([a-z][a-z0-9-]*)/g)) {
    const target = [`agents/${m[1]}.md`, `skills/${m[1]}/SKILL.md`].find(has) || `agents/${m[1]}.md`;
    refs.push({ ref: m[0], target });
  }
  for (const m of text.matchAll(/<插件根>\/([\w./-]+)/g)) refs.push({ ref: m[0], target: m[1].replace(/\/$/, '') });
  for (const m of text.matchAll(/scripts\/engineering\/gate\/([\w-]+\.mjs)/g)) refs.push({ ref: m[0], target: `skills/engineering-kit/kit/gate/${m[1]}` });
  for (const m of text.matchAll(/docs\/_templates\/([\w-]+\.md)/g)) refs.push({ ref: m[0], target: `skills/engineering-kit/kit/templates/docs/templates/${m[1]}` });
  return refs;
}

test('步骤齐全：三档路线步骤入口里都有，次序一致，四栏都写了内容', () => {
  const rows = stepRows(ENTRY);
  for (const [prefix, names] of Object.entries(STEPS)) {
    const title = [...rows.keys()].find((t) => t.startsWith(prefix));
    assert.ok(title, `入口里没有“${prefix}”一节的步骤表`);
    assert.deepEqual(rows.get(title).map((r) => r[0]), names, `“${title}”的步骤与预期不一致`);
    for (const cells of rows.get(title)) {
      assert.equal(cells.length, COLUMNS.length, `${cells[0]} 的栏数不是 ${COLUMNS.length}`);
      cells.forEach((c, i) => assert.ok(c.replace(/[\s—\-–]/g, '').length >= 4, `${cells[0]} 的“${COLUMNS[i]}”一栏是空的`));
    }
  }
  assert.equal([...rows.keys()].length, Object.keys(STEPS).length, '入口里有清单之外的步骤表');
});

test('工具落地：每一步的工具都指向插件里存在的文件、子代理或脚本', () => {
  const missing = [];
  for (const rows of stepRows(ENTRY).values()) {
    for (const cells of rows) {
      for (const { ref, target } of toolRefs(cells[3])) if (!has(target)) missing.push(`${cells[0]}：${ref} → ${target}`);
      assert.doesNotMatch(cells[3], /\/(simplify|code-review|security-review)\b/, `${cells[0]} 的工具栏用了只有 Claude Code 才有的命令`);
    }
  }
  assert.deepEqual(missing, []);
  assert.deepEqual(toolRefs(ENTRY).filter((r) => !has(r.target)).map((r) => `${r.ref} → ${r.target}`), []);
  assert.ok(toolRefs(ENTRY).length >= 25, '没有从入口里解析到足够的工具引用');
});

test('工具落地：入口点名的方法文档小节和步骤号都存在，核心方法文档都被入口用到', () => {
  const bad = [];
  for (const m of ENTRY.matchAll(/\]\(references\/([\w-]+)\.md\)[^“|\n]{0,3}“([^”]+)”/g)) {
    const headings = read(`${ENTRY_DIR}/references/${m[1]}.md`).split('\n').filter((l) => /^#{2,3} /.test(l)).map((l) => l.replace(/^#+ (\d+\. )?/, ''));
    if (!headings.includes(m[2])) bad.push(`${m[1]}.md 没有“${m[2]}”这一节`);
  }
  for (const m of ENTRY.matchAll(/\]\(references\/debugging\.md\) 第 ([\d、–-]+) 步/g)) {
    for (const n of m[1].match(/\d+/g) || []) if (!read(`${ENTRY_DIR}/references/debugging.md`).includes(`### 第 ${n} 步`)) bad.push(`debugging.md 没有第 ${n} 步`);
  }
  assert.deepEqual(bad, []);
  const steps = [...stepRows(ENTRY).values()].flat().map((c) => c[3]).join('\n');
  for (const name of CORE_REFS) assert.ok(steps.includes(`(references/${name}.md)`), `没有哪一步用到 ${name}.md`);
  assert.deepEqual(fs.readdirSync(path.join(PLUGIN, ENTRY_DIR, 'references')).sort(), REFS.map((n) => `${n}.md`).sort());
});

test('授权口径：分流写明受 R2 约束，可选加强单列，不复述规则原文', () => {
  const line = (key) => ENTRY.split('\n').find((l) => l.includes(key)) || '';
  assert.match(line('先说判断'), /R2/, '分流的“先说判断”没有写明按 R2');
  for (const key of ['可以直接做', '先得到批准', '始终单独授权的事项']) assert.ok(line(key), `分流没有写“${key}”`);
  assert.ok(line('先得到批准').includes('只做只读的事，说明判断和打算怎么做，得到批准后才改文件、提交或安装'));
  assert.ok(line('先得到批准').includes('新提出的描述或问句不因'));
  const builtin = ENTRY.split('\n').filter((l) => /`\/(simplify|code-review|security-review)`/.test(l));
  assert.equal(builtin.length, 1);
  assert.match(builtin[0], /可选加强.*不能代替/);
  assert.match(ENTRY, /## 用户授权“按推荐执行”后怎么推进/);
});

test('双模式自洽：lite 默认与 strict 可选文档齐全，默认配置与模板一致', () => {
  assert.ok(has('skills/engineering-kit/references/process.md'), '缺少轻量版 process.md');
  assert.ok(has('skills/engineering-kit/references/strict-process.md'), '缺少严格版 strict-process.md');
  assert.ok(has(`${ENTRY_DIR}/references/review.md`), '缺少轻量版 review.md');
  assert.ok(has(`${ENTRY_DIR}/references/strict-review.md`), '缺少严格版 strict-review.md');
  const strictReview = read(`${ENTRY_DIR}/references/strict-review.md`);
  assert.ok(strictReview.includes('ek-review/1'), 'strict-review.md 应保留 ek-review/1 规范');
  const strictProc = read('skills/engineering-kit/references/strict-process.md');
  for (const cmd of ['review.mjs pass|fail --reviewer', '--kind code', '--kind consistency', 'merge.mjs <编号>']) {
    assert.ok(strictProc.includes(cmd), `strict-process.md 缺复审流程的命令：${cmd}`);
  }
  const tpl = JSON.parse(read('skills/engineering-kit/kit/templates/engineering.config.json'));
  assert.equal(tpl.modules.gate.mode, 'lite', '新装模板应默认 mode: lite');
  // commentMode 不写死在模板里：默认随模式（lite 关、strict 开），切到 strict 时注释检查自动恢复
  assert.equal(tpl.rules.commentMode, undefined, '新装模板不应写死 commentMode');
  assert.equal(DEFAULTS.mode, 'strict', '未写 mode 的老项目配置默认兼容 strict');
});

test('出处：改写的方法文档文末注明来源，第三方声明、组件清单、README 与之相符', () => {
  const notices = read('THIRD_PARTY_NOTICES.md');
  const components = fs.readFileSync(path.join(ROOT, 'COMPONENTS.md'), 'utf8');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  const sources = {
    ponytail: { url: 'https://github.com/DietrichGebert/ponytail', copyright: 'Copyright (c) 2026 DietrichGebert', docs: ['build', 'self-review'] },
    'agent-skills': { url: 'https://github.com/addyosmani/agent-skills', copyright: 'Copyright (c) 2025 Addy Osmani', docs: ['planning', 'build', 'debugging', 'review'] },
  };
  assert.ok(readme.includes('(COMPONENTS.md)') && readme.includes('(plugin/THIRD_PARTY_NOTICES.md)'), 'README 应链接组件版本清单与第三方声明');
  for (const [name, s] of Object.entries(sources)) {
    const section = notices.split(/^## /m).find((x) => new RegExp(`^\\d+\\. ${name}$`).test(x.split('\n')[0]));
    assert.ok(section, `第三方声明里没有 ${name} 一节`);
    const row = components.split('\n').find((l) => l.startsWith(`| ${name} |`));
    assert.ok(row, `COMPONENTS.md 里没有 ${name}`);
    const version = row.split('|')[3].trim().split('（')[0];
    for (const text of [s.url, `版本：${version}`, '原许可：MIT', s.copyright, '我们的改动：']) assert.ok(section.includes(text), `第三方声明的 ${name} 一节缺：${text}`);
    for (const doc of s.docs) {
      const tail = read(`${ENTRY_DIR}/references/${doc}.md`).split('\n---\n').pop();
      for (const text of ['出处：', s.url, version, 'MIT 许可', s.copyright, '改动：', 'THIRD_PARTY_NOTICES.md']) assert.ok(tail.includes(text), `${doc}.md 文末的出处缺：${text}`);
    }
  }
  const version = JSON.parse(read('.claude-plugin/plugin.json')).version;
  assert.ok(components.includes(`${version}：`) && readme.includes(`（${version}）`), `COMPONENTS.md 或 README 里的插件版本不是 ${version}`);
});

const DOCS = [`${ENTRY_DIR}/SKILL.md`, ...CORE_REFS.map((n) => `${ENTRY_DIR}/references/${n}.md`)];
const norm = (s) => s.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[\s*`>\-0-9.、，：]/g, '');
const sentences = (text) => text.replace(/```[\s\S]*?```/g, '').split('\n').filter((l) => !/^\s*#/.test(l)).flatMap((l) => l.split(/[。；|]/)).map(norm).filter((k) => k.length >= 16 && (k.match(/[一-龥]/g) || []).length >= 8);

test('命令参数：文档里给脚本写的参数，脚本里都有', () => {
  const bad = [];
  for (const doc of DOCS) {
    for (const span of read(doc).match(/`[^`\n]*(?<![\w-])(sync|gate|review|merge|hygiene|verify|external-review)\.mjs[^`\n]*`/g) || []) {
      const script = span.match(/(?<![\w-])(sync|gate|review|merge|hygiene|verify|external-review)\.mjs/)[1];
      let src = read(script === 'sync' ? 'skills/engineering-kit/kit/sync.mjs' : `skills/engineering-kit/kit/gate/${script}.mjs`);
      if (script === 'sync') src = src.slice(src.indexOf('function parseArgs'), src.indexOf('\n}\n', src.indexOf('function parseArgs')));
      for (const flag of span.match(/--[a-z][a-z-]*/g) || []) {
        if (!new RegExp(`${flag}(?![a-z-])`).test(src)) bad.push(`${doc}：${script}.mjs 没有参数 ${flag}`);
      }
    }
  }
  assert.deepEqual(bad, []);
});

test('章节引用：各文档点名的小节、“第 N 节”和子代理名都存在', () => {
  const bad = [];
  const headings = (rel) => read(rel).split('\n').filter((l) => /^#{2,3} /.test(l)).map((l) => l.replace(/^#+ /, ''));
  for (const doc of DOCS) {
    const text = read(doc);
    const resolve = (link) => path.posix.normalize(path.posix.join(path.posix.dirname(doc), link));
    for (const m of text.matchAll(/\]\(([^)\s#]+\.md)\)[^“|\n]{0,3}“([^”]+)”/g)) {
      if (!headings(resolve(m[1])).some((h) => h.replace(/^\d+\. /, '') === m[2])) bad.push(`${doc}：${m[1]} 没有“${m[2]}”这一节`);
    }
    for (const m of text.matchAll(/\]\(([^)\s#]+\.md)\)[^|\n，。；]{0,8}?第 (\d+)(?:(?: 到 |、)(\d+))? 节/g)) {
      for (const n of [m[2], m[3]].filter(Boolean)) {
        if (!headings(resolve(m[1])).some((h) => h.startsWith(`${n}. `))) bad.push(`${doc}：${m[1]} 没有第 ${n} 节`);
      }
    }
    for (const m of text.matchAll(/product-dev:([a-z][a-z0-9-]*)/g)) if (![`agents/${m[1]}.md`, `skills/${m[1]}/SKILL.md`].some(has)) bad.push(`${doc}：没有 ${m[0]}`);
  }
  assert.deepEqual(bad, []);
});

test('不复述规则：入口和方法文档里没有 R1–R10 的原句', () => {
  const rules = read('skills/engineering-kit/kit/rules/AGENTS.block.md').split('\n').filter((l) => /^- R\d+ /.test(l));
  assert.equal(rules.length, 10);
  const bad = [];
  for (const doc of DOCS) {
    const text = norm(read(doc));
    for (const rule of rules) for (const s of sentences(rule.replace(/^- R\d+ [^：]*：/, ''))) if (text.includes(s)) bad.push(`${doc} 复述了 ${rule.slice(2, 5).trim()}：${s.slice(0, 24)}`);
  }
  assert.deepEqual(bad, []);
});

test('process.md 不复述套件流程文档：入口版只留入口独有的内容，通用细则链接到套件版', () => {
  const KIT_LINK = '../../engineering-kit/references/process.md';
  const mine = read(`${ENTRY_DIR}/references/process.md`);
  const kitRel = 'skills/engineering-kit/references/process.md';
  const kit = read(kitRel);
  const kitHeadings = kit.split('\n').filter((l) => /^#{2,3} /.test(l)).map((l) => l.replace(/^#+ /, ''));
  const links = [...mine.matchAll(/\]\(([^)\s#]+)\)/g)].map((m) => m[1]);
  assert.ok(links.filter((l) => l === KIT_LINK).length >= 8, '入口版指向套件版 process.md 的链接太少');
  const numbered = new Set([...mine.matchAll(/\]\(\.\.\/\.\.\/engineering-kit\/references\/process\.md\) 第 (\d+) 节/g)].map((m) => m[1]));
  for (const n of ['1', '2', '3', '4', '5', '6', '7', '8', '10']) {
    assert.ok(numbered.has(n), `入口版没有指向套件版第 ${n} 节`);
    assert.ok(kitHeadings.some((h) => h.startsWith(`${n}. `)), `套件版没有第 ${n} 节`);
  }
  const kitSents = new Set(sentences(kit));
  for (const doc of DOCS) assert.deepEqual(sentences(read(doc)).filter((x) => kitSents.has(x)), [], `${doc} 与套件版 process.md 出现同一句：只写一处`);
});

test('设计角色的兼任与模型：规则只写在设计总控第 1 节，入口引用它、不另写一套', () => {
  const orch = read('skills/product-design-orchestrator/SKILL.md');
  const sec1 = orch.split(/^## /m).find((s) => s.startsWith('1. '));
  for (const text of [
    '只有“修订一个角色的一份已有产物”时，主对话才可以兼任该角色',
    '新建产物，或一次改动涉及两个以上角色的，另开角色上下文，不兼任',
    '需求角色和架构角色用不弱于主对话的模型',
    '原型角色可以用中档模型',
  ]) assert.ok(sec1.includes(text), `设计总控第 1 节缺：${text}`);
  const pointers = ENTRY.split('\n').filter((l) => l.includes('兼任'));
  assert.ok(pointers.length >= 1 && pointers.every((l) => /总控.{0,60}第 1 节/.test(l)), '入口提到兼任的地方没有指向设计总控第 1 节');
});

test('第三方版本：声明里的提交号与组件清单一致', () => {
  const notices = read('THIRD_PARTY_NOTICES.md');
  const components = fs.readFileSync(path.join(ROOT, 'COMPONENTS.md'), 'utf8');
  for (const name of ['ponytail', 'agent-skills']) {
    const commit = components.split('\n').find((l) => l.startsWith(`| ${name} |`)).match(/提交 ([0-9a-f]{7,})/);
    assert.ok(commit, `COMPONENTS.md 里 ${name} 没有提交号`);
    const section = notices.split(/^## /m).find((x) => new RegExp(`^\\d+\\. ${name}$`).test(x.split('\n')[0]));
    assert.ok(section.includes(`提交 ${commit[1]}`), `第三方声明里 ${name} 的提交号不是 ${commit[1]}`);
  }
});

test('分流与授权：授权的实质句子、三档路线、L1 短路线与合并入口都没有走样', () => {
  const line = (key) => ENTRY.split('\n').find((l) => l.includes(key)) || '';
  // 这几句决定 agent 会不会未经批准动手，逐字钉住
  assert.ok(line('**先得到批准**').includes('只做只读的事，说明判断和打算怎么做，得到批准后才改文件、提交或安装'), '“先得到批准”一条被改了');
  assert.ok(line('**先得到批准**').includes('新提出的描述或问句不因“已授权按推荐执行”变成要求'), '没有写明按推荐执行的授权不覆盖新提出的问句');
  assert.ok(line('**可以直接做**').includes('不改文件也不切换检出的复现'), '只读的范围没有限定为不改文件的复现');
  assert.ok(!/或已授权按推荐执行时[^。；]*(直接|开始)/.test(ENTRY), '又出现了“已授权按推荐执行就可以直接做”的写法');
  assert.ok(line('| 复现与定位根因 |').includes('动手改文件（加日志、`git bisect`、写测试）前须按第 1 节获批并开分支'), '修 bug 没有写明改文件前先得到批准');
  assert.ok(line('实际安装、升级、回滚').includes('须先获用户批准（R2）'), '装或升级套件没有写明先得到批准');
  assert.ok(line('| 装工程底座与配闸门 |').includes('安装前按 R2/R6 确认目录与授权'), '装工程底座的授权被放宽了');
  assert.ok(line('**始终单独授权的事项**').includes('按 R2 办，不因路线已开始而省略'), '“始终单独授权”一条被改了');
  assert.ok(line('没有远程仓库时').includes('由用户决定合并') && line('没有远程仓库时').includes('建远程仓库是外部动作，先得到用户批准'), '没有远程仓库时的合并与建库授权走样了');
  // 分流表：每一档各自的路线
  const routing = ENTRY.split(/^## /m).find((s) => s.startsWith('1. 分流'));
  const route = (kind) => (routing.split('\n').find((l) => l.startsWith(`| **${kind}`)) || '').split('|')[3]?.trim() ?? '';
  assert.match(route('L1 Quick'), /^第 6 节（开分支 → .*PR 与 CI → 经合并入口合并/);
  assert.equal(route('L2 Standard'), '常规功能走第 3 节 → 第 4 节；复杂 bug 走第 5 节 → 第 4 节');
  assert.match(route('L3 Full'), /^第 2 节.*→ 第 4 节/);
  assert.equal(route('装或升级工程套件'), '第 7 节');
  // L1 短路线：先开分支，经 PR、CI 与合并入口；合并入口判定须复审的不能靠改档位绕过
  for (const kind of ['小新增 / 小改动 / 简单 bug', '只改文档']) {
    const row = ENTRY.split('\n').find((l) => l.startsWith(`| **${kind}** |`)) || '';
    const steps = row.split('|')[2]?.split('→').map((s) => s.trim()) ?? [];
    assert.equal(steps[0], '开分支', `“${kind}”没有先开分支`);
    assert.ok(steps.includes('PR 与 CI') && steps.at(-1) === '经合并入口合并', `“${kind}”没有经 PR、CI 与合并入口`);
  }
  assert.ok(ENTRY.includes('不改档位绕过'), 'L1 没有写明合并入口要求复审时不能改档位绕过');
  // 合并入口：两种模式都不直接 gh pr merge
  assert.ok(line('| 合并与收工 |').includes('merge.mjs <PR>') && line('| 合并与收工 |').includes('不直接 `gh pr merge`'), '合并与收工没有写明只经 merge.mjs');
  const block = read('skills/engineering-kit/kit/rules/AGENTS.block.md');
  assert.ok(block.includes('两种模式都不得直接 `gh pr merge`'), '规则块没有写明两种模式都不得直接合并');
  assert.ok(block.split('\n').find((l) => l.startsWith('- R7 ')).includes('每个任务从最新主干开分支'), 'R7 又只要求 L2/L3 开分支');
});

test('模型分档、测试阶段与复审循环：R9 写明分档，入口和方法文档只引用它；strict 复审细则与四个测试阶段都在', () => {
  const r9 = read('skills/engineering-kit/kit/rules/AGENTS.block.md').split('\n').find((l) => l.startsWith('- R9 '));
  for (const text of ['复审者不共享作者上下文', '按任务分档', '用户指定的优先', '优先用脚本', '子代理报告不当作完成证据']) assert.ok(r9.includes(text), `R9 缺：${text}`);
  const review = read(`${ENTRY_DIR}/references/review.md`);
  assert.ok(review.includes('按 R9 分档') && review.includes('显式指定模型'), 'review.md 第 1 节的模型一段没有引用 R9 分档');
  const strict = read(`${ENTRY_DIR}/references/strict-review.md`);
  for (const h of ['### 首轮任务书', '### 修后复核任务书', '## 8. 一轮与修复循环']) assert.ok(strict.includes(h), `strict-review.md 缺“${h}”`);
  for (const text of ['以本任务书为准', '不按置信度过滤', '数据由主对话原样落盘', '`dispositions`', '反转验证']) assert.ok(strict.includes(text), `strict-review.md 缺：${text}`);
  for (const cmd of ['accept', '--user-decision', '--kind consistency', 'defer --kind consistency']) assert.ok(strict.includes(cmd), `strict-review.md 缺 ${cmd}`);
  const proc = read(`${ENTRY_DIR}/references/process.md`);
  const phases = proc.split('## 测试的四个阶段')[1]?.split(/^## /m)[0] ?? '';
  for (const row of ['| 开发中 |', '| 首次候选 |', '| 修复后 |', '| 最终提交 |']) assert.ok(phases.includes(row), `process.md 的测试阶段缺 ${row}`);
  assert.ok(phases.includes('gate.mjs --affected') && phases.includes('CI 全量通过'), '测试阶段缺按影响范围或最终提交的 CI 全量');
});

test('复审细则交叉引用与交付顺序：strict 任务书指向 strict-review.md，lite 任务书固定被审提交，入口保留未装套件分支与显式建分支', () => {
  const strictReview = read('skills/product-dev/references/strict-review.md');
  assert.ok(!strictReview.includes('{review.md 的绝对路径}'), 'strict 任务书不能指向轻量版 review.md');
  assert.match(strictReview, /\{strict-review\.md 的绝对路径\}/);
  for (const f of ['skills/engineering-kit/references/strict-process.md', 'skills/engineering-kit/SKILL.md']) {
    assert.ok(!/(?<!strict-)review\.md`? 第 \d 节/.test(read(f)), `${f} 里按节号引用的复审细则须指向 strict-review.md`);
  }
  const review = read('skills/product-dev/references/review.md');
  assert.match(review, /被审提交完整哈希/);
  assert.match(review, /差异文件/);
  assert.match(review, /实际审查的提交/);
  assert.ok(!review.includes('...HEAD`'), '轻量任务书不能让复审者审会变动的 HEAD');
  const skill = read(`${ENTRY_DIR}/SKILL.md`);
  assert.match(skill, /已有项目没装工程套件：不自动装/);
  assert.match(skill, /git switch -c <分支> <远端>\/<主干>/);
  assert.match(skill, /已有项目的高危变更[^\n]*不装底座/);
  assert.match(skill, /`strict`（含未写 `mode` 的老项目）按 \[strict-review\.md\]/);
  assert.ok(!strictReview.includes('references/review.md`'), 'strict 任务书旁的实际路径不能指向轻量 review.md');
  assert.ok(!/engineering-kit\/references\/process\.md\) 第 4 节/.test(strictReview), 'strict 的登记与轮次说明须指向 strict-process.md 第 4 节');
  assert.match(review, /git merge-base/);
  assert.match(review, /git show \{被审提交完整哈希\}/);
  assert.match(skill, /`strict` 的 `pre-push` 流程例外：推送前须先完成下一步的独立复审并登记/);
  assert.match(skill, /--review "<复审者>：通过" --review-commit <被审提交完整提交号>/);
});
