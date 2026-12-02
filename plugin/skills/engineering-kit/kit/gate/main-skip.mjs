// main 推送复用已合并 PR 的 CI：同时核对合并提交、Git 树和 PR 最终提交上的 CheckRun 与提交状态。
// 证据缺失或 GitHub 查询失败时返回照常运行全量测试的依据，无需项目配置。
import { appendFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { defaultGh, isMain, runGh } from './lib.mjs';

/** 输入 main 提交、仓库、必需检查名和可选 gh 执行器，返回 { skip, reason, pr, headSha }。查询异常转为不跳过，保留单行原因用于作业输出。 */
export function decideMainSkip({ sha, repo, require: required = [], gh = defaultGh }) {
  let pr = null;
  let headSha = null;
  const result = (skip, reason) => ({ skip, reason: reason.replace(/[\r\n]+/g, ' '), pr, headSha });
  const commits = `repos/${repo}/commits`;
  const api = (endpoint, ...options) => runGh(gh, ['api', endpoint, '-H', 'Accept: application/vnd.github+json', ...options]);
  try {
    const pages = JSON.parse(api(`${commits}/${sha}/pulls`, '--paginate', '--slurp'));
    const matches = pages.flat().filter((p) => p?.merged_at && p.base?.ref === 'main' && p.merge_commit_sha === sha);
    if (matches.length !== 1) return result(false, `main 提交 ${sha} 对应的已合并 PR 数量为 ${matches.length}，无法确定唯一 PR`);
    const match = matches[0];
    if (!Number.isSafeInteger(match.number) || match.number < 1) return result(false, '关联 PR 缺少有效编号');
    pr = match.number;
    if (typeof match.head?.sha !== 'string' || !match.head.sha.trim()) return result(false, `PR #${pr} 缺少最终提交`);
    headSha = match.head.sha;

    const treeOf = (oid) => JSON.parse(api(`${commits}/${oid}`))?.commit?.tree?.sha;
    const mainTree = treeOf(sha);
    const prTree = treeOf(headSha);
    if (typeof mainTree !== 'string' || !mainTree.trim() || typeof prTree !== 'string' || !prTree.trim()) {
      return result(false, `main 提交 ${sha} 或 PR #${pr} 最终提交 ${headSha} 缺少树号`);
    }
    if (mainTree !== prTree) return result(false, `main 提交 ${sha} 的树 ${mainTree} 与 PR #${pr} 最终提交 ${headSha} 的树 ${prTree} 不同`);

    const lines = api(`${commits}/${headSha}/check-runs?per_page=100`, '--paginate', '--jq', '.check_runs[]|{name,status,conclusion}').trim();
    if (!lines) return result(false, `PR #${pr} 最终提交 ${headSha} 没有 CI 检查`);
    const passed = new Set();
    const checks = lines.split(/\r?\n/);
    for (const line of checks) {
      const check = JSON.parse(line);
      if (typeof check?.name !== 'string' || !check.name.trim()) return result(false, 'CI 检查缺少名称');
      if (check.status !== 'completed') return result(false, `检查 ${check.name} 尚未完成（状态 ${check.status ?? '缺失'}）`);
      if (check.conclusion === 'neutral' || check.conclusion === 'skipped') continue;
      if (check.conclusion !== 'success') {
        return result(false, `检查 ${check.name} 的结论为 ${check.conclusion ?? '缺失'}`);
      }
      passed.add(check.name);
    }
    const missing = required.filter((name) => !passed.has(name));
    if (missing.length) return result(false, `必需检查没有成功：${missing.join('、')}`);
    if (!passed.size) return result(false, '最终提交的 CheckRun 没有成功项');
    const response = JSON.parse(api(`${commits}/${headSha}/status`, '--paginate', '--slurp'));
    const statusPages = Array.isArray(response) ? response : [response];
    if (!statusPages.length || statusPages.some((page) => !Array.isArray(page?.statuses))) {
      return result(false, '提交状态响应缺少 statuses 列表');
    }
    const statuses = statusPages.flatMap((page) => page.statuses);
    const evidence = `已核对 ${checks.length} 项 CheckRun 和 ${statuses.length} 项提交状态`;
    for (const status of statuses) {
      if (status?.state !== 'success') return result(false, `${evidence}，提交状态 ${status?.context ?? '（未知名称）'} 为 ${status?.state ?? '缺失'}`);
    }
    return result(true, `main 提交 ${sha} 与 PR #${pr} 最终提交 ${headSha} 的树相同（${mainTree}），CI 通过，${evidence}`);
  } catch (error) {
    return result(false, `查询或解析 GitHub CI 依据失败：${error?.message ?? error}`);
  }
}

if (isMain(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { sha: { type: 'string' }, repo: { type: 'string' }, require: { type: 'string' } } });
    if (!values.sha?.trim() || !values.repo?.trim()) throw new Error('必须提供 --sha <main 提交> 和 --repo <owner/repo>');
    const required = values.require === undefined ? [] : values.require.split(',').map((name) => name.trim());
    if (required.includes('')) throw new Error('--require 中的检查名不能为空');
    const { skip, reason } = decideMainSkip({ ...values, require: required });
    console.log(`${skip ? '跳过测试' : '照常运行全量测试'}：${reason}`);
    if (process.env.GITHUB_OUTPUT) {
      try {
        appendFileSync(process.env.GITHUB_OUTPUT, `skip=${skip}\nreason=${reason}\n`);
      } catch (error) {
        console.error(`无法写入作业输出，按全量测试处理：${error.message}`);
      }
    }
  } catch (error) {
    console.error(`参数错误：${error.message}`);
    process.exitCode = 2;
  }
}
