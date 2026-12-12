// 测试辅助：创建临时 git 仓库、写文件、提交基线。只被测试引用，不会被同步到其他项目。
// 业务含义：闸门逻辑依赖真实 git 状态（分支、工作区、未跟踪文件），所以测试用临时仓库而不是模拟数据。
// 临时目录一律经 tmpDir 建：每个测试文件跑完后（node:test 的 after 钩子）统一删除，不在系统临时目录里留下 ekit-* 目录。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';

/** 本测试文件建过的临时目录（tmpDir 登记），文件内全部测试结束后删除。 */
const created = [];

/** 在系统临时目录下新建一个以 prefix 开头的目录，并登记到用完即删的清单里。 */
export function tmpDir(prefix = 'ekit-') {
  return trackTmp(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

/** 把别处建的临时目录（如 extractTag 导出的标签目录）也登记进用完即删的清单，返回原路径。 */
export function trackTmp(dir) {
  created.push(dir);
  return dir;
}

/**
 * 删除登记过的临时目录。Windows 上 git 子进程刚退出时文件可能还被占用，删除带重试；
 * 仍删不掉的只跳过、不让测试失败（清理不是被测行为）。返回没删掉的目录。
 */
export function cleanupTmp() {
  const left = [];
  // 倒序删除：后登记的先删（例如指向临时目录的目录连接要先于它指向的目录删掉）
  for (const dir of created.splice(0).reverse()) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      left.push(dir);
    }
  }
  return left;
}

// 本文件的全部测试结束后清理（helpers 被每个测试文件导入，钩子挂在该文件的根上）
after(() => {
  cleanupTmp();
});

/** 测试用闸门配置：与模板字段一致，但测试数据更小（最短复审字数等）。 */
export const TEST_CONFIG = {
  base: 'main',
  sourceGlobs: ['src/**/*.ts'],
  testGlobs: ['test/**/*.ts'],
  reviewIgnore: ['**/*.md', 'docs/**'],
  commentMode: 'header+exports',
  testCommand: 'node pass.mjs',
  reviewers: ['feature-dev:code-reviewer', '/code-review', 'general-purpose'],
  reviewMinChars: 60,
  reviewKeyword: '结论',
  lockMaxAgeMinutes: 90,
};

/** 源文件头注释：业务职责说明，至少 8 个字。 */
export const SRC_HEADER = '// 去重模块：按标题相似度合并重复资源，是导入流程的一步。\n';

/** 在仓库里执行 git，失败时抛错并带上 stderr，便于定位测试问题。 */
export function git(cwd, args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], {
    cwd,
    encoding: 'utf8',
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} 失败：${r.stderr}`);
  return r.stdout;
}

/** 新建一个只有 main 分支的空仓库。 */
export function tmpRepo() {
  const root = tmpDir('ekit-');
  git(root, ['init', '-q', '-b', 'main']);
  git(root, ['config', 'user.name', 'test']);
  git(root, ['config', 'user.email', 'test@example.com']);
  git(root, ['config', 'commit.gpgsign', 'false']);
  return root;
}

/** 写文件（自动建目录）。 */
export function write(root, rel, text) {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
}

/** 复审报告放在仓库之外（与真实流程一致：报告不属于被审代码）。 */
export function reportFile(text) {
  const p = path.join(tmpDir('ekit-report-'), 'report.md');
  fs.writeFileSync(p, text);
  return p;
}

/** 读文件。 */
export function read(root, rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8');
}

/** 暂存全部改动并提交。 */
export function commitAll(root, msg) {
  git(root, ['add', '-A']);
  git(root, ['commit', '-q', '-m', msg, '--allow-empty']);
}

/**
 * 建一个“基线 main + 功能分支 feat”的仓库：
 * main 上有 src/dedup.ts（带头注释、导出函数）和引用它的测试，以及两个退出码不同的测试脚本。
 * 返回仓库路径，当前分支为 feat，之后的改动即“本次改动”。
 */
export function featureRepo(config = {}) {
  const root = tmpRepo();
  write(root, 'engineering.config.json', JSON.stringify({ ...TEST_CONFIG, ...config }, null, 2));
  write(root, 'src/dedup.ts', `${SRC_HEADER}export function dedup(items: string[]) {\n  return [...new Set(items)];\n}\n`);
  write(root, 'test/dedup.test.ts', "import { dedup } from '../src/dedup.ts';\nassert.ok(dedup);\n");
  write(root, 'pass.mjs', 'process.exit(0);\n');
  write(root, 'fail.mjs', 'process.exit(3);\n');
  commitAll(root, 'base');
  git(root, ['checkout', '-q', '-b', 'feat']);
  return root;
}

/** 各级别发现编号的前缀（与 gate/review-data.mjs 的 SEVERITY_PREFIX 同一口径）。 */
const PREFIX = { high: 'H', medium: 'M', low: 'L', info: 'I' };

/** 一条合格的发现（默认中级，七栏都有内容）；overrides 覆盖字段，改了级别而没给 id 时编号随级别变。 */
export function finding(overrides = {}) {
  const severity = overrides.severity ?? 'medium';
  return {
    id: `${PREFIX[severity] ?? 'M'}1`,
    severity,
    location: 'src/dedup.ts:12',
    problem: '空数组时返回 undefined。',
    trigger: '传入 [] 时。',
    reason: '调用方直接取长度会抛错，主路径上就会遇到。',
    fix: '空数组时返回 []，并补一条空数组的测试。',
    ...overrides,
  };
}

/** 一份合格的复审数据（ek-review/1）：默认是低风险、通过的代码复审，没有发现；overrides 浅合并到顶层。 */
export function reviewData(overrides = {}) {
  return {
    format: 'ek-review/1',
    kind: 'code',
    verdict: 'pass',
    risk: 'low',
    reviewedCommit: null,
    reviewedBase: null,
    sections: { 范围: '读了改动的函数、调用方和对应测试。', 作者的验证: '核对了作者给出的测试输出，没有重跑。' },
    findings: [],
    dispositions: [],
    ...overrides,
  };
}

/** 一份不通过的复审数据：一条合格的中级发现。 */
export function failingData(overrides = {}) {
  return reviewData({ verdict: 'fail', findings: [finding()], ...overrides });
}

/** 把复审数据写成仓库之外的临时 JSON 文件，返回路径；传字符串时原样写入（用来造不合法的文件）。 */
export function reviewDataFile(data = reviewData()) {
  const p = path.join(tmpDir('ekit-review-'), 'review.json');
  fs.writeFileSync(p, typeof data === 'string' ? data : JSON.stringify(data, null, 2));
  return p;
}

/** 取工作流中指定缩进处一个键及其子行，避免在另一个作业里误匹配。 */
export function workflowBlock(text, indent, key) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => line.startsWith(' '.repeat(indent) + key + ':'));
  if (start < 0) return '';
  const next = lines.slice(start + 1).findIndex((line) => line.trim() && line.search(/\S/) <= indent);
  return lines.slice(start, next < 0 ? undefined : start + next + 1).join('\n');
}

/** 两份工作流共用同一组 main 推送约束；脚本位置、必需检查、容错由调用方指定。 */
export function mainSkipWorkflowTests({ test, assert, label, workflow, command, tolerateMissing }) {
  const changes = () => workflowBlock(workflow(), 2, 'changes');
  const outputs = () => workflowBlock(changes(), 4, 'outputs');
  const steps = () => workflowBlock(changes(), 4, 'steps').split(/^      - /m).slice(1);
  const id = (step, name) => new RegExp(`^\\s*id:\\s*${name}\\s*$`, 'm').test(step);
  const skipStep = () => steps().find((step) => id(step, 'skip')) ?? '';
  const scenario = (name, fn) => test(`B10：${label}${name}`, fn);

  scenario('的 changes 作业具有三项读取权限', () => {
    const permissions = workflowBlock(changes(), 4, 'permissions');
    for (const key of ['contents', 'pull-requests', 'checks']) {
      assert.match(permissions, new RegExp(`\\b${key}:\\s*read\\b`));
    }
  });
  scenario('在 diff 和 Node 安装之后执行 skip 步骤', () => {
    const all = steps();
    const skip = all.findIndex((step) => id(step, 'skip'));
    for (const before of [all.findIndex((step) => id(step, 'diff')), all.findIndex((step) => step.includes('uses: actions/setup-node@'))]) {
      assert.ok(before >= 0 && skip > before, 'skip 须排在 diff 和 setup-node 之后');
    }
  });
  scenario('仅在 main 的 push 事件判定跳过', () => {
    assert.match(skipStep(), /^\s*if:\s*(?:\$\{\{\s*)?github\.event_name\s*==\s*'push'\s*&&\s*github\.ref\s*==\s*'refs\/heads\/main'(?:\s*\}\})?\s*$/m);
  });
  scenario('用事件的令牌、提交和仓库调用判定命令', () => {
    const step = skipStep();
    const env = workflowBlock(step, 8, 'env');
    for (const [key, field] of [['GH_TOKEN', 'token'], ['SHA', 'sha'], ['REPO', 'repository']]) {
      assert.match(env, new RegExp(`^\\s*${key}:\\s*\\$\\{\\{\\s*github\\.${field}\\s*\\}\\}\\s*$`, 'm'));
    }
    assert.ok(step.includes(command), `skip 步骤缺少命令 ${command}`);
  });
  scenario('仅在 skip 输出 true 时覆盖 diff 结果', () => {
    assert.match(outputs(), /^\s*code:\s*\$\{\{\s*steps\.skip\.outputs\.skip == 'true' && 'false' \|\| steps\.diff\.outputs\.code\s*\}\}\s*$/m);
    const tests = workflowBlock(workflow(), 2, 'test');
    assert.match(tests, /if:.*needs\.changes\.outputs\.code == 'true'/);
  });
  if (tolerateMissing) {
    scenario('缺少套件脚本时继续运行', () => assert.match(skipStep(), /^\s*continue-on-error:\s*true\s*$/m));
  }
}

import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

/** 块 1 的临时 PR。基准提交包含测试配置，被审提交含一处源文件改动。 */
export function ciPrRepo(config = {}) {
  const root = featureRepo({ reviewFlow: 'pr', reviewMinChars: 0, ...config });
  write(root, 'src/feature.ts', SRC_HEADER + 'export const feature = 1;\n');
  commitAll(root, '新增功能');
  return { root, head: git(root, ['rev-parse', 'HEAD']).trim() };
}

export const greenCheck = { __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' };
export const pendingCheck = { ...greenCheck, status: 'IN_PROGRESS', conclusion: '' };
export function ciView(head, checks = [greenCheck], extra = {}) {
  return { headRefOid: head, baseRefName: 'main', state: 'OPEN', isDraft: false, statusCheckRollup: checks, files: [{ path: 'src/feature.ts', additions: 2, deletions: 0 }], ...extra };
}

/** gh 的协议边界：只接受明确提供的子命令，保留原始参数供断言。 */
export function ciGh(view, handlers = {}) {
  const calls = [];
  let lastView;
  const gh = (args) => {
    calls.push([...args]);
    if (args[0] === 'pr' && args[1] === 'view') {
      if (args[args.indexOf('--json') + 1] === 'state,headRefOid,baseRefName' && calls.at(-2)?.[1] === 'merge') {
        return { status: 0, stdout: JSON.stringify({ state: 'MERGED', headRefOid: lastView.headRefOid, baseRefName: lastView.baseRefName }), stderr: '' };
      }
      lastView = typeof view === 'function' ? view(args) : view;
      return { status: 0, stdout: JSON.stringify(lastView), stderr: '' };
    }
    if (args[0] === 'api' && handlers.api) return handlers.api(args);
    if (args[0] === 'pr' && handlers[args[1]]) return handlers[args[1]](args);
    throw new Error('意外的 gh 调用：' + args.join(' '));
  };
  return Object.assign(gh, { calls });
}

/** 常规合并夹具：请求成功，后续查询确认 MERGED。 */
export function mergedPrGh(view) {
  return ciGh(view, { merge: () => ({ status: 0, stdout: '', stderr: '' }), comment: () => ({ status: 0, stdout: '', stderr: '' }) });
}

export function ciReviewOptions(root, head, kind = 'code', data = {}) {
  const reviewedBase = git(root, ['merge-base', 'main', head]).trim();
  const report = reviewData({ kind, reviewedCommit: head, reviewedBase, ...data });
  return { root, pr: '7', kind, verdict: report.verdict, reviewer: 'feature-dev:code-reviewer',
    summary: '已核对本次改动', reportPath: reviewDataFile(report), gh: ciGh(ciView(head)) };
}

/** Git 引用直接反映实际持有的套件锁。 */
export function heldLocks(root) {
  return git(root, ['for-each-ref', '--format=%(refname:strip=3)', 'refs/engineering-gate/locks/']).trim().split(/\s+/).filter(Boolean).sort();
}

/** 虚拟时钟；超过约定轮数就报错，防止轮询回归把测试挂死。 */
export function ciClock(limit = 24) {
  let elapsed = 0;
  const sleeps = [];
  return { sleeps, now: () => elapsed, sleep(ms) {
    if (!(ms > 0) || sleeps.length >= limit) throw new Error('CI 轮询没有在预期上限内结束');
    elapsed += ms;
    sleeps.push(ms);
  } };
}

/** 作为独立 Node 进程的预加载脚本运行，真实 CLI 的 gh、CI 时钟都留在本地。 */
function installCliFixture() {
  const cp = require('node:child_process');
  const fs = require('node:fs');
  const path = require('node:path');
  const timers = require('node:timers');
  const promises = require('node:timers/promises');
  const settings = JSON.parse(process.env.EK_TEST_CLI);
  const originalSpawn = cp.spawnSync;
  const clockStart = Date.now.bind(Date);
  const monotonicStart = process.hrtime.bigint;
  let elapsed = 0;
  let viewIndex = 0;
  let lastView;
  Date.now = () => clockStart() + elapsed;
  process.hrtime.bigint = () => monotonicStart() + BigInt(elapsed) * 1000000n;
  const advance = (ms) => {
    elapsed += ms;
    if (elapsed > 7200000) throw new Error('超过测试轮询上限');
  };
  // 只在报告已落盘、原 PR 锁仍被占用时加速登记重试，保留执行器的真实超时。
  const virtualDelay = (ms) => {
    if (ms === 20000) return ms;
    const published = process.env.EK_TEST_PUBLISHED;
    if (published && ms >= 20 && ms <= 60 && fs.existsSync(published)) {
      fs.appendFileSync(settings.log, JSON.stringify({ retryMs: ms }) + '\n');
      return 15000;
    }
    return 0;
  };
  const atomicsWait = Atomics.wait;
  Atomics.wait = (...args) => {
    const delta = virtualDelay(args[3]);
    if (delta) { advance(delta); return 'timed-out'; }
    return atomicsWait(...args);
  };
  const originalTimeout = timers.setTimeout;
  globalThis.setTimeout = timers.setTimeout = (fn, ms, ...args) => {
    const delta = virtualDelay(ms);
    if (delta) { advance(delta); return originalTimeout(fn, 0, ...args); }
    return originalTimeout(fn, ms, ...args);
  };
  const promiseTimeout = promises.setTimeout;
  promises.setTimeout = (ms, ...args) => {
    const delta = virtualDelay(ms);
    if (delta) { advance(delta); return Promise.resolve(args[0]); }
    return promiseTimeout(ms, ...args);
  };
  cp.spawnSync = (cmd, args, opts) => {
    const barrier = process.env.EK_TEST_LOCK_BARRIER;
    const role = process.env.EK_TEST_LOCK_ROLE;
    if (barrier && role === 'consistency' && /^git(?:\.exe)?$/i.test(path.basename(cmd))
        && args.some((s) => s.includes('refs/engineering-gate/locks/pr-7')) && fs.existsSync(path.join(barrier, 'held'))) {
      fs.writeFileSync(path.join(barrier, 'contender'), '1');
    }
    if (!/^gh(?:\.exe)?$/i.test(path.basename(cmd))) return originalSpawn(cmd, args, opts);
    const refs = originalSpawn('git', ['for-each-ref', '--format=%(refname:strip=3)', 'refs/engineering-gate/locks/'],
      { cwd: process.cwd(), encoding: 'utf8' });
    if (refs.status !== 0) throw new Error(refs.stderr);
    const locks = refs.stdout.trim().split(/\s+/).filter(Boolean);
    if (barrier && role === 'code' && args[1] === 'view' && locks.includes('pr-7')) {
      fs.writeFileSync(path.join(barrier, 'held'), '1');
      const end = clockStart() + 20000;
      while (!fs.existsSync(path.join(barrier, 'contender'))) {
        if (clockStart() > end) throw new Error('另一项登记没有进入取锁阶段');
        atomicsWait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
      atomicsWait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
    if (process.env.EK_TEST_BLOCK_CI && opts.timeout && args[1] === 'view') {
      const start = clockStart();
      const blocked = originalSpawn(process.execPath,
        ['-e', "process.on('SIGTERM', () => {}); setTimeout(() => {}, 8000)"], opts);
      fs.appendFileSync(settings.log, JSON.stringify({ args, locks, timeout: opts.timeout,
        killSignal: opts.killSignal, elapsed: clockStart() - start, error: blocked.error?.code }) + '\n');
      return blocked;
    }
    const reportFile = process.env.EK_TEST_REPORT_READY;
    const published = reportFile ? fs.existsSync(reportFile) : undefined;
    fs.appendFileSync(settings.log, JSON.stringify({ args, locks, published }) + '\n');
    if (args[0] === 'pr' && args[1] === 'view') {
      if (args[args.indexOf('--json') + 1] === 'state,headRefOid,baseRefName') {
        const confirmed = { state: 'MERGED', headRefOid: lastView.headRefOid, baseRefName: lastView.baseRefName };
        return { status: 0, stdout: process.env.EK_TEST_MERGE_CONFIRM ?? JSON.stringify(confirmed), stderr: '' };
      }
      lastView = published === false ? settings.views[0]
        : locks.includes('pr-7') && settings.lockedView ? settings.lockedView
        : settings.views[Math.min(viewIndex++, settings.views.length - 1)];
      return { status: 0, stdout: JSON.stringify(lastView), stderr: '' };
    }
    if (args[0] === 'pr' && args[1] === 'merge') return { status: 0, stdout: '', stderr: '' };
    throw new Error('未预期的 gh 调用：' + args.join(' '));
  };
  if (process.env.EK_TEST_BREAK_CONFIG_ON) {
    const originalRename = fs.renameSync;
    fs.renameSync = (src, dest) => {
      originalRename(src, dest);
      if (path.resolve(dest) === path.resolve(process.env.EK_TEST_BREAK_CONFIG_ON)) {
        fs.writeFileSync(path.join(process.cwd(), 'engineering.config.json'), '{');
      }
    };
  }
  require('node:module').syncBuiltinESMExports();
}

export function ciCli(root, entry, args, views, { lockedView, env = {} } = {}) {
  return ciCliCommand(root, entry, args, views, { lockedView, env }).sync();
}

export function ciCliCommand(root, entry, args, views, { lockedView, env = {} } = {}) {
  const dir = tmpDir('ekit-ci-cli-');
  const preload = path.join(dir, 'fake.cjs');
  const log = path.join(dir, 'calls.jsonl');
  fs.writeFileSync(preload, '(' + installCliFixture.toString() + ')();');
  const cli = fileURLToPath(new URL('../gate/' + entry + '.mjs', import.meta.url));
  const argv = ['--require', preload, cli, ...args];
  const options = {
    cwd: root, encoding: 'utf8', timeout: 120000,
    env: { ...process.env, ...env, EK_TEST_CLI: JSON.stringify({ views, lockedView, log }) },
  };
  const result = (status, stdout, stderr) => {
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [];
    return { status, message: stdout + stderr, calls };
  };
  return {
    sync() {
      const proc = spawnSync(process.execPath, argv, options);
      if (proc.error) throw proc.error;
      return result(proc.status, proc.stdout, proc.stderr);
    },
    run() {
      return new Promise((resolve, reject) => execFile(process.execPath, argv, options, (err, stdout, stderr) => {
        if (err && (typeof err.code !== 'number' || err.killed)) reject(err);
        else resolve(result(err?.code ?? 0, stdout, stderr));
      }));
    },
  };
}
