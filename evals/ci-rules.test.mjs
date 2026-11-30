// 本仓库的复审时点和 main 推送工作流须与套件的 CI 规则一致。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { mainSkipWorkflowTests, workflowBlock } from '../components/engineering-kit/kit/tests/helpers.mjs';

const read = (rel) => fs.readFileSync(new URL('../' + rel, import.meta.url), 'utf8');
const workflow = () => read('.github/workflows/plugin-checks.yml');

for (const file of ['AGENTS.md', 'docs/release/README.md']) {
  test(`B1：${file} 允许复审与 CI 并行开始`, () => {
    const doc = read(file);
    assert.doesNotMatch(doc, /CI\s*(?:都|全部)?\s*(?:成功|通过)后才?(?:做|开始|进行)(?:独立)?(?:代码)?复审|CI\s*(?:都|全部)?\s*(?:成功|通过)后才做（/);
    assert.match(doc, /(?:复审|双审)[^\n。；|]{0,80}可(?:以)?与\s*CI\s*并行/);
  });
  test(`B1：${file} 要求 Linux、Windows CI 全过后才登记和合并`, () => {
    assert.match(read(file), /Linux\s*[、和与]\s*Windows\s*CI\s*(?:全部|均|都|全)(?:通过|成功|过)后才[^\n。；|]*登记[^\n。；|]*合并/);
  });
}

mainSkipWorkflowTests({
  test, assert, label: 'plugin-checks.yml', workflow,
  command: 'node components/engineering-kit/kit/gate/main-skip.mjs --sha "$SHA" --repo "$REPO" --require "Plugin tests (ubuntu-latest),Plugin tests (windows-latest)"',
  tolerateMissing: false,
});

test('B10：plugin-checks.yml 文件头说明树相同且 PR 检查通过才跳过', () => {
  const comments = workflow().split(/^on:/m)[0].split('\n').filter((line) => line.startsWith('#')).join('\n');
  assert.doesNotMatch(comments, /每次合并后全量再跑/);
  assert.match(comments, /树.{0,15}(相同|相等|一致)/);
  assert.match(comments, /PR.{0,35}(?:CI|检查).{0,25}(通过|成功|全过)/i);
  assert.match(comments, /其[余他].{0,15}(照常|全量)|否则.{0,15}(照常|全量)/);
});

test('B10：release 分支推送仍触发 plugin-checks 全量测试', () => {
  const yaml = workflow();
  assert.match(workflowBlock(workflowBlock(yaml, 0, 'on'), 2, 'push'), /release\/\*\*/);
  const changes = workflowBlock(yaml, 2, 'changes');
  const diff = changes.split(/^      - /m).find((step) => /^\s*id:\s*diff\s*$/m.test(step));
  assert.ok(diff);
  assert.match(diff, /\$EVENT.*!=.*pull_request.*code=true/);
});

test('B10：发布标签上的 release-artifacts 仍运行发布测试', () => {
  const yaml = read('.github/workflows/release-artifacts.yml');
  assert.match(workflowBlock(workflowBlock(yaml, 0, 'on'), 2, 'push'), /tags:[\s\S]*v\*/);
  const job = workflowBlock(yaml, 2, 'package');
  assert.match(job, /run: node --test evals\/\*\.test\.mjs/);
  assert.doesNotMatch(job, /main-skip\.mjs|steps\.skip\.outputs\.skip/);
});
