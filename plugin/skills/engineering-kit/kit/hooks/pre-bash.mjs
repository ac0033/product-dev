// Claude Code PreToolUse 钩子（Bash / PowerShell）：把推送闸门变成对 agent 的硬约束。
// 业务含义：agent 执行 git push / gh pr create 前先核对闸门，未通过则拒绝执行；直接合并 PR（gh pr merge、
// 或 gh api 调用 pulls/<n>/merge）一律拒绝，合并只经合并入口 merge.mjs（pr 流程）或项目约定的入口。
// 跳过 git 钩子的推送（git push --no-verify 及其缩写、git -c core.hooksPath=… push）一律拒绝：本钩子只核对工作区，
// 实际推送的引用（推别的分支、显式 refspec）由 git 的 pre-push 钩子交给 verify.mjs --pre-push 核对，跳过它就没人核对引用了。
// 核对的是命令实际推送所在的工作树：解析 git -C、先行的 cd 得出目录（pushDirs），说不准时退回会话目录；同一会话里从另一个工作树推送不被会话目录的状态错拦。
// 输入：stdin 的 JSON（tool_name、tool_input.command、cwd）。退出码 2 表示拒绝，原因写到 stderr 反馈给 agent。
// 局限：按命令文本切词判断，防误操作，挡不住刻意绕过；终端里直接 git push 不经过本钩子，靠 git pre-push 钩子兜底。
// 认不出的写法完整列在套件 SKILL.md 第 6 节“推送钩子拦不住什么”（以那里为准，本文件不另列全）。
// 钩子自身出错时放行并打印提示，避免钩子故障把整个工作流卡死。
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain, loadConfig, repoRoot } from '../gate/lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const VERIFY = path.join(here, '..', 'gate', 'verify.mjs');

/**
 * 两种引号方言：sh（Bash 工具，双引号里 \" 等是转义）与 ps（PowerShell 工具，反斜杠原样、反引号是转义、引号里 "" 与 '' 表示一个引号）。
 * 钩子同时挂在 Bash 与 PowerShell 两个工具上，同一段文字按两种方言切词的结果可能不同（PowerShell 的 "D:\proj\" 在 sh 方言下
 * 会吞掉后面整条命令），所以凡依赖切词的判断都按两种方言各做一遍，取较严的结果。
 */
const DIALECTS = ['sh', 'ps'];

/** 把引号里的内容去掉（只留空引号），按方言识别引号的边界；用于 gh pr create 与可再执行结构里 | > 的判断。 */
function stripQuoted(command, dialect = 'sh') {
  const re = dialect === 'ps' ? /"(?:[^"`]|`.|"")*"|'(?:[^']|'')*'/gs : /"(?:[^"\\]|\\.)*"|'[^']*'/g;
  return command.replace(re, '""');
}

/** 分类结果的优先级：同一条命令里出现多种时取最严的（合并 > 跳过钩子的推送 > 推送 > 其他）。 */
const RANK = { other: 0, push: 1, bypass: 2, merge: 3 };

/**
 * 按 shell 的规则把命令切成段（引号外的 ; & | 换行分段）和词：引号去掉、内容保留（"--no-verify" 与 --no-verify 是同一个词）；
 * 引号外的重定向符（< > 连同前导数字与 &，如 2> &> >&2）切成独立的词（git push --no-verify>out.txt 里的 --no-verify 照样是参数）。
 * dialect 为 sh（默认）时按 POSIX sh 的引号规则切：引号外的 \x 是 x（echo it\'s 里的 \' 不开引号），反斜杠加换行是续行；
 * 双引号里只有 \" \\ \$ \` 是转义（去掉反斜杠），反斜杠加换行是续行，其余反斜杠原样保留；单引号里没有转义。
 * dialect 为 ps 时按 PowerShell 的引号规则切：反斜杠一律原样（C:\x\git.exe、"D:\proj\" 都是路径）；双引号里反引号转义下一个字符、
 * "" 是一个引号；单引号里 '' 是一个引号；引号外反引号转义下一个字符（git push --no-ver`ify 即 --no-verify），反引号加换行是续行；
 * here-string（@' 或 @" 后紧跟换行，到行首的 '@ 或 "@ 为止）的内容是一个词，里面的引号不算。
 * info（可选）：切词中遇到没收尾的引号（或 here-string）时置 info.unclosed = true——这时后面的内容全被当成引号里的文字。
 * 返回 [[词, ...], ...]。只做判断用，不追求完整的 shell 语法（不处理子命令替换的嵌套等）。
 */
export function shellSegments(command, dialect = 'sh', info = {}) {
  const ps = dialect === 'ps';
  const segs = [];
  let words = [];
  let cur = null;
  const flush = () => {
    if (cur !== null) words.push(cur);
    cur = null;
  };
  const endSeg = () => {
    flush();
    if (words.length) segs.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ps && ch === '`' && i + 1 < command.length) {
      const next = command[++i]; // PowerShell 引号外的反引号：转义下一个字符，后跟换行是续行
      if (next !== '\n') cur = (cur ?? '') + next;
    } else if (!ps && ch === '\\' && i + 1 < command.length) {
      const next = command[++i]; // sh 引号外的反斜杠：转义下一个字符，后跟换行是续行
      if (next !== '\n') cur = (cur ?? '') + next;
    } else if (ps && ch === '@' && (command[i + 1] === "'" || command[i + 1] === '"') && /^\r?\n/.test(command.slice(i + 2))) {
      // PowerShell here-string：@' / @" 加换行开头，到行首的 '@ / "@ 结束，内容原样（不含首尾换行）
      const q = command[i + 1];
      const start = i + 2 + (command[i + 2] === '\r' ? 2 : 1);
      const m = new RegExp(`\\r?\\n${q}@`).exec(command.slice(start));
      if (m) {
        cur = (cur ?? '') + command.slice(start, start + m.index);
        i = start + m.index + m[0].length - 1;
      } else {
        info.unclosed = true;
        cur = (cur ?? '') + command.slice(start);
        i = command.length;
      }
    } else if (ch === '"' || ch === "'") {
      let j = i + 1;
      let text = '';
      for (; j < command.length; j++) {
        const c = command[j];
        const next = command[j + 1];
        if (c === ch) {
          if (ps && next === ch) {
            text += ch; // PowerShell 引号里连写两个引号表示一个引号
            j++;
            continue;
          }
          break;
        }
        if (ch === '"' && !ps && c === '\\' && next !== undefined && '"\\$`\n'.includes(next)) {
          j++;
          if (next !== '\n') text += next;
        } else if (ch === '"' && ps && c === '`' && next !== undefined) {
          j++;
          if (next !== '\n') text += next;
        } else text += c;
      }
      if (j >= command.length) info.unclosed = true;
      cur = (cur ?? '') + text;
      i = j; // 停在收尾引号上（没有收尾引号时到结尾）
    } else if (ch === '<' || ch === '>' || (ch === '&' && command[i + 1] === '>')) {
      // 重定向符切成独立的词：前导的文件描述符数字（2>）、&>、>&2 / 2>&1 的 & 与数字连在一起，目标另成一个词
      let tok = '';
      if (cur !== null && /^\d+$/.test(cur)) {
        tok = cur;
        cur = null;
      } else flush();
      let j = i;
      if (command[j] === '&') tok += command[j++];
      while (j < command.length && /[<>]/.test(command[j])) tok += command[j++];
      if (command[j] === '&') {
        tok += command[j++];
        while (j < command.length && /[\d-]/.test(command[j])) tok += command[j++];
      }
      words.push(tok);
      i = j - 1;
    } else if (/[;&|\n]/.test(ch)) endSeg();
    else if (/\s/.test(ch)) flush();
    else cur = (cur ?? '') + ch;
  }
  endSeg();
  return segs;
}

/** git 的可执行文件名（git、git.exe，允许带路径）。 */
const GIT_EXE = /(?:^|[\\/])git(?:\.exe)?$/i;

/** 一个配置项写法（core.hooksPath=…，或 --config-env 的 core.hooksPath=ENV）的键是不是 core.hooksPath（不分大小写）。 */
const isHooksPathKey = (s) => s.split('=')[0].trim().toLowerCase() === 'core.hookspath';

/** 环境变量赋值词：名字=值。 */
const ASSIGN = /^([A-Za-z_]\w*)=(.*)$/s;

/**
 * git push 的识别口径：一段命令里出现 git 可执行文件、其后（跳过全局选项）是 push，就算推送，不论它在段里的什么位置
 * （strace、ssh、dotenv 等任何包装命令之后都认，不靠包装命令清单）。唯一例外：它所在命令的命令词是只输出文本、
 * 不执行参数的命令（TEXT_COMMANDS），这时它的参数里的 git push 不算（echo git push --no-verify 不拦）；
 * 而且只在整条命令里没有可能把文本再执行的结构时才适用（见 mayReexec：管道、重定向、子命令替换、eval 等），否则照样算推送。
 * 一段里的“命令”从这些位置开始：段首；子命令替换、分组、脚本块的开头（词以 ( $( @( ` { 开头，或单独的 {）；
 * find 的 -exec、-execdir、-ok、-okdir 之后。所以 echo $(git push) 里的 git 属于子命令替换，照样算推送。
 * 找命令词时从命令起点跳过这些前缀：环境变量赋值（名字=值，收集起来供 core.hooksPath 判断）；重定向（>file、2> file）；
 * shell 关键字 if then else elif do while until !；常见包装命令及其选项（WRAPPERS，表里列出的选项带一个独立的值，一并跳过）。
 * WRAPPERS 只用来找命令词（sudo echo … 的命令词是 echo）和收集前缀里的赋值（env -i X=… git push），不限制推送的识别：
 * 不在表里的包装命令本身就是命令词，它不在 TEXT_COMMANDS 里，后面的 git push 照样算。
 */
const KEYWORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', '!']);
const WRAPPERS = {
  env: { values: ['-u', '--unset', '-C', '--chdir', '-P'] }, // -P 是 BSD env 的命令查找路径；-S 另在 analyzeSegment 里拆值
  command: { values: [] },
  builtin: { values: [] },
  exec: { values: ['-a'] },
  sudo: { values: ['-u', '-g', '-h', '-c', '-p', '-C', '-D', '-r', '-t', '-U', '-T', '-R', '--user', '--group', '--host', '--login-class', '--prompt', '--close-from', '--chdir', '--role', '--type', '--other-user', '--command-timeout', '--chroot'] },
  doas: { values: ['-u', '-C', '-a'] },
  nohup: { values: [] },
  time: { values: ['-f', '--format', '-o', '--output'] },
  nice: { values: ['-n', '--adjustment'] },
  timeout: { values: ['-s', '--signal', '-k', '--kill-after'], positional: 1 }, // 时长是一个位置参数
};

/**
 * 只输出文本、不执行参数的命令：它们的参数里的 git push 不是推送。宁少勿多，拿不准的不进清单（不进清单只会偏严）：
 * echo、printf，PowerShell 的 Write-Host、Write-Output、Write-Error，查找文本的 grep、egrep、fgrep、rg、findstr、Select-String。
 * git 自己的子命令（log、grep、commit 等）不在清单里：git commit -m x git push 这种未加引号的参数会按推送核对（偏严）。
 */
const TEXT_COMMANDS = new Set(['echo', 'printf', 'write-host', 'write-output', 'write-error', 'grep', 'egrep', 'fgrep', 'rg', 'findstr', 'select-string']);

/** 命令名：去掉路径和 .exe，转小写（PowerShell 命令不分大小写；/usr/bin/env 与 env 同样识别）。 */
const cmdName = (w) => w.replace(/^.*[\\/]/, '').replace(/\.exe$/i, '').toLowerCase();

/** 从命令起点 i 起跳过前缀（规则见上），返回命令词的下标；前缀里的环境变量赋值追加到 assigns。 */
function commandAt(words, i, assigns) {
  while (i < words.length) {
    const w = words[i];
    if (w === '') {
      i++;
      continue;
    }
    if (ASSIGN.test(w)) {
      assigns.push(w);
      i++;
      continue;
    }
    if (/^(?:\d*|&)[<>]/.test(w)) {
      i += /^(?:\d*|&)[<>]+$/.test(w) ? 2 : 1; // >、2>、&> 后面一个词是重定向目标；>&2、2>&1 自身完整
      continue;
    }
    const name = cmdName(w);
    if (KEYWORDS.has(name)) {
      i++;
      continue;
    }
    const wrapper = Object.hasOwn(WRAPPERS, name) ? WRAPPERS[name] : null;
    if (!wrapper) return i;
    i++;
    let positional = wrapper.positional ?? 0;
    while (i < words.length) {
      const o = words[i];
      if (o.startsWith('-')) {
        i += wrapper.values.includes(o) ? 2 : 1;
        continue;
      }
      if (positional > 0) {
        positional--;
        i++;
        continue;
      }
      break; // 包装命令的选项结束：接下来回到外层循环，可能还有赋值（env 的）或另一层包装
    }
  }
  return i;
}

/** git 与子命令之间带一个独立值的全局选项（git.c 的 handle_options；--exec-path 不带独立值，单写时只打印路径就退出）。 */
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--config-env', '--git-dir', '--work-tree', '--namespace', '--super-prefix', '--attr-source', '--shallow-file']);

/** env -S 的几种写法（-S <值>、-S<值>、--split-string <值>、--split-string=<值>）：是时返回值的来源，不是时返回 null。 */
function envSplitValue(w, next) {
  if (w === '-S' || w === '--split-string') return next === undefined ? null : { value: next, consumed: 2 };
  if (/^-S./s.test(w)) return { value: w.slice(2), consumed: 1 };
  if (w.startsWith('--split-string=')) return { value: w.slice('--split-string='.length), consumed: 1 };
  return null;
}

/**
 * 一段命令的分析：返回 { words, commands: [{ start, at, assigns }] }。
 * words 是去掉了开头的 ( $( @( ` { 与结尾的 ) ` }（括号类符号）的词；env -S 的值按 shell 规则拆开拼回原处——
 * 只在 env 自身的选项区（env 之后、第一个既不是选项也不是赋值的词之前）认，命令词之后的 -S 是那个命令的参数，不拆；
 * 值按调用方的方言（dialect）拆，与这一段的切词口径一致。
 * commands 是段里各个命令：start 是起点，at 是命令词的下标，assigns 是它前缀里的环境变量赋值，sub 表示它由 ( $( @( ` { 开头。
 */
function analyzeSegment(segWords, dialect = 'sh') {
  const words = [];
  const starts = [0];
  const subs = new Set(); // 由 ( $( @( ` { 开头的命令（子命令替换、分组、子表达式、脚本块）的起点
  let envOpts = false; // 正处在 env 自身的选项区
  for (let i = 0; i < segWords.length; i++) {
    const raw = segWords[i];
    const w = raw.replace(/^(?:\$?\(|@\(|`|\{)+/, '').replace(/[)`}]+$/, '');
    if (envOpts) {
      const split = envSplitValue(w, segWords[i + 1]);
      if (split) {
        words.push(...shellSegments(split.value, dialect).flat());
        i += split.consumed - 1;
        envOpts = false; // -S 的值就是要执行的命令
        continue;
      }
      if (w.startsWith('-') && WRAPPERS.env.values.includes(w) && i + 1 < segWords.length) {
        words.push(w, segWords[++i]);
        continue;
      }
      if (!w.startsWith('-') && !ASSIGN.test(w)) envOpts = false;
    }
    if (/^(?:\$?\(|@\(|`|\{)/.test(raw)) {
      starts.push(words.length);
      subs.add(words.length);
    }
    words.push(w);
    if (cmdName(w) === 'env') envOpts = true;
    if (/^-(?:exec|execdir|ok|okdir)$/.test(w)) starts.push(words.length);
  }
  const commands = [...new Set(starts)].map((start) => {
    const assigns = [];
    return { start, at: commandAt(words, start, assigns), assigns, sub: subs.has(start) };
  });
  return { words, commands };
}

/**
 * 下标 at 处是不是 git push：返回 { globals: 全局选项设的配置项, args: push 之后的参数（到本段结束）}，不是时返回 null。
 * 全局选项：-C、-c、--config-env、--git-dir、--work-tree、--namespace 等带独立值（见 GIT_VALUE_OPTS），
 * -c 与 --config-env（也可写成 --config-env=…）的值收集起来；其余 -x / --xxx[=…] 跳过。
 */
function gitPushAt(words, at) {
  if (!GIT_EXE.test(words[at])) return null;
  const globals = [];
  const dirs = []; // -C 的值，按出现顺序
  let redirected = false; // 用了 --git-dir / --work-tree：git 实际用的目录不由 -C 决定
  let j = at + 1;
  while (j < words.length && words[j].startsWith('-')) {
    const w = words[j];
    if (GIT_VALUE_OPTS.has(w)) {
      if ((w === '-c' || w === '--config-env') && j + 1 < words.length) globals.push(words[j + 1]);
      if (w === '-C' && j + 1 < words.length) dirs.push(words[j + 1]);
      if (w === '--git-dir' || w === '--work-tree') redirected = true;
      j += 2;
    } else {
      if (w.startsWith('--config-env=')) globals.push(w.slice('--config-env='.length));
      if (/^--(?:git-dir|work-tree)=/.test(w)) redirected = true;
      j += 1;
    }
  }
  return words[j] === 'push' ? { globals, args: words.slice(j + 1), dirs, redirected } : null;
}

/** 把文本当命令再执行的命令词：eval、source、.（sh 的点命令、PowerShell 的点源）、iex、Invoke-Expression。 */
const REEXEC_COMMANDS = new Set(['eval', 'source', '.', 'iex', 'invoke-expression']);

/**
 * 命令里有没有可能把文本命令的输出再执行的结构；有就不适用文本命令例外（宁严勿松，与按正则判断时同样严）：
 *   引号外的 |（echo … | sh、| iex）、>（echo … > p.sh; sh p.sh）、<(（source <(echo …)）；
 *   $( 或反引号（$(echo git push …) 当命令词、eval $(…)），引号里出现也算；
 *   段里有命令的命令词是 REEXEC_COMMANDS 之一。
 * 引号边界与切词按两种方言（DIALECTS）各判一次，任一方言下有就算。
 */
function mayReexec(command) {
  if (/\$\(|`/.test(command)) return true;
  return DIALECTS.some(
    (d) =>
      /[|>]|<\(/.test(stripQuoted(command, d)) ||
      shellSegments(command, d).some((seg) => {
        const { words, commands } = analyzeSegment(seg, d);
        return commands.some((c) => REEXEC_COMMANDS.has(cmdName(words[c.at] ?? '')));
      }),
  );
}

/**
 * 一段命令里的全部 git push（口径见上）：逐个词找 git push，再看它属于哪个命令（起点不超过它的最后一个命令）；
 * 它在那个命令的命令词之后、而命令词是只输出文本的命令时不算——只在 textExempt 为真（整条命令没有可再执行的结构，见 mayReexec）、
 * 且那个命令不是由 ( $( { 等开头的子表达式时如此（子表达式的输出总会交给别的命令：Set-Content p.ps1 -Value (echo …)）。
 */
function pushesIn(segWords, textExempt, dialect) {
  return scanPushes(segWords, dialect)
    .filter((x) => !(textExempt && x.textArg))
    .map((x) => x.push);
}

/** 一段命令里找到的每个 git push：{ push, textArg }，textArg 表示它在普通命令（非子表达式）里、且是文本命令的参数。 */
function scanPushes(segWords, dialect) {
  const { words, commands } = analyzeSegment(segWords, dialect);
  const found = [];
  for (let i = 0; i < words.length; i++) {
    const push = gitPushAt(words, i);
    if (!push) continue;
    const owner = commands.filter((c) => c.start <= i).at(-1);
    const textArg = Boolean(owner && !owner.sub && i > owner.at && TEXT_COMMANDS.has(cmdName(words[owner.at] ?? '')));
    found.push({ push, textArg });
  }
  return found;
}

/**
 * 命令里的环境变量赋值有没有把 core.hooksPath 交给 git：GIT_CONFIG_KEY_<n>=core.hooksPath，或 GIT_CONFIG_PARAMETERS 里含 core.hooksPath。
 * 只认赋值位置：命令前缀里的 名字=值（含 env [选项]、sudo 等常见包装命令之后的，见 commandAt；strace 这类不在 WRAPPERS 里的包装之后的赋值不认）、单独一条的赋值语句、export / set 的参数（不分大小写，含 cmd 的 Set），
 * 以及 PowerShell 的 $env:名字=值（= 两边可有空格）；echo 的参数之类不算。
 * 偏严：不要求赋值作用于那条 git push——同一条命令里任何一处这样的赋值都算（例如 GIT_CONFIG_KEY_0=core.hooksPath git status; git push）。
 * 理由：要准确判断须追踪变量作用域（前缀赋值只作用于一条命令；单独的赋值语句对已导出的变量会影响之后的 git；export 影响之后全部），
 * 判错就是漏拦；把 core.hooksPath 写进 GIT_CONFIG_* 又和推送写在同一条命令里，正常工作几乎遇不到，误拦代价小。
 */
function envSetsHooksPath(segs, dialect) {
  const hit = (assign) => {
    const m = ASSIGN.exec(assign);
    if (!m) return false;
    const [, name, value] = m;
    return (/^GIT_CONFIG_KEY_\d+$/i.test(name) && isHooksPathKey(value)) || (/^GIT_CONFIG_PARAMETERS$/i.test(name) && /core\.hookspath/i.test(value));
  };
  for (const words of segs) {
    if (/^\$env:/i.test(words[0] ?? '')) {
      const m = /^\$env:([\w]+)\s*=\s*(.*)$/i.exec(words.join(' '));
      if (m && hit(`${m[1]}=${m[2]}`)) return true;
      continue;
    }
    if (['export', 'set'].includes((words[0] ?? '').toLowerCase())) {
      if (words.slice(1).some(hit)) return true;
      continue;
    }
    if (analyzeSegment(words, dialect).commands.some((c) => c.assigns.some(hit))) return true;
  }
  return false;
}

/**
 * 命令里的 git push 与它有没有跳过 git 钩子（逐段按 shell 词判断，引号里的文字不是参数，但被引号包住的整个词照样是参数）：
 *   push 的参数里有 --no-verify（git 接受唯一前缀，--no-veri、--no-verif 同样生效）；-n 是 --dry-run，不算；
 *   git 与 push 之间的全局选项设了 core.hooksPath（-c、--config-env）；
 *   命令里用环境变量（GIT_CONFIG_KEY_<n>、GIT_CONFIG_PARAMETERS）设了 core.hooksPath，且有 git push（偏严，见 envSetsHooksPath）。
 * 返回 { push: 有没有 git push, bypass: 有没有跳过钩子 }。
 * textExempt：是否适用文本命令例外（classify 按 mayReexec 算好传入）；dialect：按哪种引号方言切词（classify 两种都调用，取较严）。
 * 局限见套件 SKILL.md 第 6 节“推送钩子拦不住什么”（换行续行、双引号里的子命令替换、变量展开、别名、事先写进配置文件的等）。
 */
function gitPushes(command, textExempt, dialect) {
  const segs = shellSegments(command, dialect);
  const pushes = segs.flatMap((seg) => pushesIn(seg, textExempt, dialect));
  if (pushes.length === 0) return { push: false, bypass: false };
  const bypass =
    pushes.some((p) => p.args.some((a) => /^--no-veri(?:f|fy)?$/.test(a)) || p.globals.some(isHooksPathKey)) || envSetsHooksPath(segs, dialect);
  return { push: true, bypass };
}

/**
 * 判断命令属于哪一类：merge（拒绝）、bypass（跳过 git 钩子的推送，拒绝）、push（先核对）、other（放行）。
 * merge 从严：直接在原始文本上匹配，引号里也拦（gh api "…/merge" 不能绕过）。
 * git push 按 shell 词判断（gitPushes，口径见 KEYWORDS 上方的说明）；gh pr create 只看引号外的命令；
 * sh -c / bash -c 等的引号载荷再分类一次（bash -c "git push" 拦得住），几种结果取最严的。
 * 依赖引号边界的判断（git push、gh pr create、引号载荷）都按 sh、ps 两种方言各做一遍（见 DIALECTS），取较严的结果。
 */
function classifyNew(command, depth = 0, outerReexec = false) {
  // gh 允许全局选项（-R owner/repo 等），所以用“同一段命令内出现 pr merge”来判断；gh.exe 与 git.exe 同样识别
  if (/\bgh(?:\.exe)?\b[^\n;&|]*\bpr\s+merge\b/.test(command) || /\bgh(?:\.exe)?\b[^\n]*\/pulls\/\d+\/merge/.test(command)) return 'merge';
  // 外层有可再执行结构（bash -c "echo …" | sh）时，载荷里同样不适用文本命令例外
  const reexec = outerReexec || mayReexec(command);
  let kind = 'other';
  const raise = (k) => {
    if (RANK[k] > RANK[kind]) kind = k;
  };
  for (const d of DIALECTS) {
    const git = gitPushes(command, !reexec, d);
    if (git.bypass) raise('bypass');
    else if (git.push || /\bgh(?:\.exe)?\b[^\n;&|]*\bpr\s+create\b/.test(stripQuoted(command, d))) raise('push');
  }
  if (depth < 3) {
    // 引号载荷按两种方言的引号规则各取一次：sh（双引号里 \" 是转义）、ps（反引号转义，引号里 "" 与 '' 表示一个引号）
    const inners = [
      /\b(?:bash|sh|zsh|pwsh|powershell|cmd)\s+(?:-c|-Command|\/c)\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/gi,
      /\b(?:bash|sh|zsh|pwsh|powershell|cmd)\s+(?:-c|-Command|\/c)\s+(?:"((?:[^"`]|`.|"")*)"|'((?:[^']|'')*)')/gis,
    ];
    for (const inner of inners) {
      let m;
      while ((m = inner.exec(command)) !== null) raise(classifyNew(m[1] ?? m[2] ?? '', depth + 1, reexec));
    }
  }
  return kind;
}

/**
 * 新判定比旧判定松时，能不能取新判定：只有一种情形——命令里找到的 git push 全是文本命令（TEXT_COMMANDS）的参数
 * （两种方言下都如此，且至少找到一个；在子表达式里的不算文本命令参数），两种方言切词都没有未收尾的引号，
 * 整条命令也没有可再执行的结构（mayReexec 为假）。这时旧判定的 push / bypass 是把 echo git push 这类文字当成了命令。
 */
function relaxable(command) {
  if (mayReexec(command)) return false;
  let textPushes = 0;
  for (const d of DIALECTS) {
    const info = {};
    const segs = shellSegments(command, d, info);
    if (info.unclosed) return false;
    for (const seg of segs) {
      for (const x of scanPushes(seg, d)) {
        if (!x.textArg) return false;
        textPushes++;
      }
    }
  }
  return textPushes > 0;
}

/**
 * 判断命令属于哪一类：merge（拒绝）、bypass（跳过 git 钩子的推送，拒绝）、push（先核对）、other（放行）。
 * 结果不比旧判定（legacyClassify，main 上首版的算法）松：取新判定（classifyNew）与旧判定中较严的；
 * 唯一例外是旧判定判 push / bypass、新判定判 other，且 relaxable 的条件全部满足（文本命令参数里的 git push），这时取新判定。
 * 这样新判定切词上的任何疏漏（如引号被误判为没收尾、吞掉后面的推送）都不会让结果比旧判定松。
 */
export function classify(command) {
  const fresh = classifyNew(command);
  const old = legacyClassify(command);
  if (RANK[fresh] >= RANK[old]) return fresh;
  if (fresh === 'other' && relaxable(command)) return fresh;
  return old;
}

/** 改变当前目录的命令（cd 及其别名）。 */
const CD_COMMANDS = new Set(['cd', 'chdir', 'pushd', 'set-location', 'sl']);

/** 撤销或回到之前目录的命令：出现后当前目录说不准。 */
const RESTORE_COMMANDS = new Set(['popd', 'pop-location', 'push-location']);

/** 认不准的目录写法：变量、命令替换、通配、%变量%、以 ~ 开头（主目录）、cd - （上一个目录）。 */
const UNRESOLVABLE_DIR = /^~|^-$|[$`*?%]/;

/**
 * cd 命令的目标目录：第一个不是选项的参数（PowerShell 的 -Path、-LiteralPath 取其后的值，cmd 的 /d 跳过）。
 * 没有目录（回到主目录）、有多个目录或目录写法认不准（UNRESOLVABLE_DIR）时返回 null。
 */
function cdTarget(words, at) {
  const dirs = [];
  for (let i = at + 1; i < words.length; i++) {
    const w = words[i];
    if (/^(?:\d*|&)[<>]/.test(w)) {
      if (/^(?:\d*|&)[<>]+$/.test(w)) i++; // > 与 2> 后面一个词是重定向目标；2>&1 自身完整
    } else if (/^-(?:literal)?path$/i.test(w)) {
      if (i + 1 < words.length) dirs.push(words[++i]);
    } else if (w === '-' || !/^(?:-|\/d$)/i.test(w)) dirs.push(w);
  }
  return dirs.length === 1 && !UNRESOLVABLE_DIR.test(dirs[0]) ? dirs[0] : null;
}

/**
 * 命令里每个 git push / gh pr create 实际所在的目录（绝对路径，去重，按出现顺序）：从会话目录 cwd 起，
 * 依次应用先行的 cd / pushd / Set-Location，再应用 git 的 -C（多个依次叠加，相对路径相对前一个目录）。
 * 说不准的一律退回会话目录（与按会话目录核对时一样严，不会漏）：目录写法含变量、%变量%、~、命令替换、通配；cd 没有目录或是 cd -；
 * cd 出现在 ( ) { } 子 shell、管道、|| 或后台 & 的命令里（它不一定影响后面的推送）；cd 前面已有别的命令（`a && cd x; git push`
 * 里 cd 可能没执行）或在 if / then / do 等条件、循环段里；命令里有 popd、Pop-Location、Push-Location；
 * 用了 --git-dir、--work-tree、GIT_DIR、GIT_WORK_TREE、core.worktree、env -C。
 * 没找到任何推送（例如推送写在 bash -c 的引号载荷里）时也是会话目录。dialects 是切词用的引号方言：钩子知道工具是 PowerShell 还是
 * Bash 时只传对应的一种（Windows 路径里的反斜杠在两种方言下切法不同），不知道时两种都试，目录取并集。
 */
export function pushDirs(command, cwd, dialects = DIALECTS) {
  // git 实际用的目录由环境变量、配置或 env -C 另行指定：不解析
  if (/GIT_(?:DIR|WORK_TREE)\b|core\.worktree|\benv\b[^;&|\n]*\s(?:-C|--chdir)\b/i.test(command)) return [cwd];
  const found = new Set();
  for (const d of dialects) {
    // 重定向里的 & 不是后台符（2>&1、&>）；剩下的单个 & 或任何 | 都让 cd 的作用说不准
    const flaky = /\||(?<!&)&(?!&)/.test(stripQuoted(command, d).replace(/\d*[<>]&\d*-?|&>>?/g, ''));
    let cur = cwd;
    let known = true;
    let seenOther = false; // 前面已有不是 cd 的命令：之后的 cd 可能因 &&、if 等条件没执行，也可能被 popd 等撤销
    for (const seg of shellSegments(command, d)) {
      const { words, commands } = analyzeSegment(seg, d);
      // analyzeSegment 会去掉词首的 $( 与反引号，命令替换要在原始词上认（cd $(pwd)/../wt 的目录是算出来的）
      const subst = seg.some((w) => /\$\(|`/.test(w));
      // 条件、循环、函数的关键字开头的段（then cd x、do cd x）里的 cd 不一定执行
      const conditional = KEYWORDS.has(cmdName(seg[0] ?? '')) || ['for', 'case', 'function', 'select'].includes(cmdName(seg[0] ?? ''));
      let cdOnly = true;
      for (const c of commands) {
        const name = cmdName(words[c.at] ?? '');
        if (RESTORE_COMMANDS.has(name)) known = false; // popd、Pop-Location、Push-Location：当前目录不再能按顺序推算
        if (!CD_COMMANDS.has(name)) {
          if (words[c.at] !== undefined) cdOnly = false;
          continue;
        }
        const to = cdTarget(words, c.at);
        if (flaky || subst || c.sub || seenOther || conditional || to === null) known = false;
        else if (known) cur = path.resolve(cur, to);
      }
      if (conditional || !cdOnly) seenOther = true;
      for (const { push } of scanPushes(seg, d)) {
        let dir = cur;
        let ok = known && !subst && !push.redirected;
        for (const c of ok ? push.dirs : []) {
          const next = UNRESOLVABLE_DIR.test(c) ? null : gitChdir(dir, c);
          if (next === null) ok = false;
          else dir = next;
        }
        found.add(ok ? dir : cwd);
      }
      for (let i = 0; i < words.length; i++) {
        if (!/(?:^|[\\/])gh(?:\.exe)?$/i.test(words[i])) continue;
        const p = words.indexOf('pr', i + 1);
        if (p > i && words[p + 1] === 'create') found.add(known ? cur : cwd);
      }
    }
  }
  return found.size > 0 ? [...found] : [cwd];
}

/**
 * git -C <c> 实际进入的目录：git 用 chdir，按文件系统解析（先进符号链接、再走 ..），不能像 path.resolve 那样按字符串折叠 ..。
 * 先取 from 的真实路径，再把 c 原样拼上交给 realpath；目录不存在（git 自己也会报错）时返回 null，调用方退回会话目录。
 */
function gitChdir(from, c) {
  try {
    const base = fs.realpathSync.native(from);
    // Windows 上 /x、\x 这类没有盘符的根路径落在“当前盘”：git 的当前盘是前一次 -C 进入的盘，不是钩子进程的盘
    const rootless = process.platform === 'win32' && /^[\\/](?![\\/])/.test(c);
    const baseRoot = path.parse(base).root; // C:\ 或 UNC 的 \\server\share\
    const drive = /^[A-Za-z]:/.test(baseRoot) ? baseRoot.slice(0, 2) : baseRoot.replace(/[\\/]$/, '');
    const joined = rootless ? `${drive}${c}` : path.isAbsolute(c) ? c : `${base}${path.sep}${c}`;
    const real = fs.realpathSync.native(joined);
    return fs.statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** 目录所在仓库的 git 公共目录（真实路径）；目录不存在或不在仓库里返回 null。同一仓库的各个工作树公共目录相同。 */
function commonDir(dir) {
  const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) return null;
  try {
    return fs.realpathSync.native(r.stdout.trim());
  } catch {
    return null;
  }
}

/**
 * dir 是不是与会话目录同一个仓库（同一个仓库的另一个工作树也算）。核对只针对会话仓库的各个工作树：
 * 别的仓库（会话里顺手推送的另一个项目）按它自己的规则，套件的推送闸门对它没有意义，这时仍按会话目录核对，与改动前一样。
 */
function sameRepo(dir, session) {
  const a = commonDir(dir);
  return a !== null && a === commonDir(session);
}

// ---------------------------------------------------------------------------------------------
// 旧判定（main 上 0.7.0 首版的判定逻辑，原样复制，只把标识符加了 legacy 前缀、去掉 export 和共用的 RANK）。
// 用途：作为新判定的下限——classify 的结果取两者较严的，新判定只在 relaxable 的条件全部满足时才能比它松
// （见 classify 上方的说明）。不要修改这一段；要改判定口径，改上面的新判定。
// ---------------------------------------------------------------------------------------------

/** 把引号里的内容去掉（只留空引号），使提交说明、grep 关键字里的 “git push” 不被当成命令。 */
function legacyStripQuoted(command) {
  return command.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, '""');
}

/** 一段 git push 命令：全局选项（-C、-c、--xxx）在第 1 组，push 之后到本段结束（; & | 换行）的参数在第 2 组。 */
const LEGACY_GIT_PUSH = /\bgit(?:\.exe)?((?:\s+(?:-C\s+\S+|-c\s+\S+|--?[\w-]+(?:=\S+)?))*)\s+push\b([^\n;&|]*)/g;

/**
 * 按 shell 的规则把命令切成段（引号外的 ; & | 换行分段）和词：引号去掉、内容保留（"--no-verify" 与 --no-verify 是同一个词），
 * 双引号里认反斜杠转义。返回 [[词, ...], ...]。只做判断用，不追求完整的 shell 语法（不处理换行续行、子命令替换等）。
 */
function legacyShellSegments(command) {
  const segs = [];
  let words = [];
  let cur = null;
  const flush = () => {
    if (cur !== null) words.push(cur);
    cur = null;
  };
  const endSeg = () => {
    flush();
    if (words.length) segs.push(words);
    words = [];
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      let text = '';
      for (; j < command.length && command[j] !== ch; j++) {
        if (ch === '"' && command[j] === '\\' && j + 1 < command.length) text += command[++j];
        else text += command[j];
      }
      cur = (cur ?? '') + text;
      i = j; // 停在收尾引号上（没有收尾引号时到结尾）
    } else if (/[;&|\n]/.test(ch)) endSeg();
    else if (/\s/.test(ch)) flush();
    else cur = (cur ?? '') + ch;
  }
  endSeg();
  return segs;
}

/** git 的可执行文件名（git、git.exe，允许带路径）。 */
const LEGACY_GIT_EXE = /(?:^|[\\/])git(?:\.exe)?$/i;

/** 一个配置项写法（core.hooksPath=…，或 --config-env 的 core.hooksPath=ENV）的键是不是 core.hooksPath（不分大小写）。 */
const legacyIsHooksPathKey = (s) => s.split('=')[0].trim().toLowerCase() === 'core.hookspath';

/**
 * 一段命令里的 git push：返回 { globals: 全局选项设的配置项, args: push 之后的参数 }，不是 git push 时返回 null。
 * git 与子命令之间的全局选项：-C <路径>、-c <键=值>、--config-env <键=环境变量>（也可写成 --config-env=…），其余 -x / --xxx[=…] 跳过。
 */
function legacyGitPushIn(words) {
  for (let i = 0; i < words.length; i++) {
    if (!LEGACY_GIT_EXE.test(words[i])) continue;
    const globals = [];
    let j = i + 1;
    while (j < words.length && words[j].startsWith('-')) {
      const w = words[j];
      if (w === '-C' || w === '-c' || w === '--config-env') {
        if (w !== '-C' && j + 1 < words.length) globals.push(words[j + 1]);
        j += 2;
      } else {
        if (w.startsWith('--config-env=')) globals.push(w.slice('--config-env='.length));
        j += 1;
      }
    }
    if (words[j] === 'push') return { globals, args: words.slice(j + 1) };
  }
  return null;
}

/**
 * 命令里的环境变量赋值有没有把 core.hooksPath 交给 git：GIT_CONFIG_KEY_<n>=core.hooksPath，或 GIT_CONFIG_PARAMETERS 里含 core.hooksPath。
 * 只认赋值位置：一段命令开头的 名字=值（前面可有 env、export、set），以及 PowerShell 的 $env:名字=值（= 两边可有空格）；echo 的参数之类不算。
 */
function legacyEnvSetsHooksPath(segs) {
  const hit = (name, value) =>
    (/^GIT_CONFIG_KEY_\d+$/i.test(name) && legacyIsHooksPathKey(value)) || (/^GIT_CONFIG_PARAMETERS$/i.test(name) && /core\.hookspath/i.test(value));
  for (const words of segs) {
    let i = 0;
    if (/^\$env:/i.test(words[0] ?? '')) {
      const joined = words.join(' ');
      const m = /^\$env:([\w]+)\s*=\s*(.*)$/i.exec(joined);
      if (m && hit(m[1], m[2])) return true;
      continue;
    }
    if (['env', 'export', 'set'].includes(words[0])) i = 1;
    for (; i < words.length; i++) {
      const m = /^([A-Za-z_]\w*)=(.*)$/s.exec(words[i]);
      if (!m) break;
      if (hit(m[1], m[2])) return true;
    }
  }
  return false;
}

/**
 * 命令里有没有跳过 git 钩子的 git push（逐段按 shell 词判断，引号里的文字不是参数，但被引号包住的整个词照样是参数）：
 *   push 的参数里有 --no-verify（git 接受唯一前缀，--no-veri、--no-verif 同样生效）；-n 是 --dry-run，不算；
 *   git 与 push 之间的全局选项设了 core.hooksPath（-c、--config-env）；
 *   命令里用环境变量（GIT_CONFIG_KEY_<n>、GIT_CONFIG_PARAMETERS）设了 core.hooksPath，且有 git push。
 * 局限：换行续行（\ 或 `）、子命令替换、别名、事先 git config 写进配置文件的都不处理。
 */
function legacySkipsGitHooks(command) {
  const segs = legacyShellSegments(command);
  const pushes = segs.map(legacyGitPushIn).filter(Boolean);
  if (pushes.length === 0) return false;
  for (const p of pushes) {
    if (p.args.some((a) => /^--no-veri(?:f|fy)?$/.test(a))) return true;
    if (p.globals.some(legacyIsHooksPathKey)) return true;
  }
  return legacyEnvSetsHooksPath(segs);
}

/**
 * 判断命令属于哪一类：merge（拒绝）、bypass（跳过 git 钩子的推送，拒绝）、push（先核对）、other（放行）。
 * merge 从严：直接在原始文本上匹配，引号里也拦（gh api "…/merge" 不能绕过）。
 * push 与 bypass 只看引号外的命令；sh -c / bash -c 等的引号载荷再分类一次（bash -c "git push" 拦得住），几种结果取最严的。
 */
function legacyClassify(command, depth = 0) {
  // gh 允许全局选项（-R owner/repo 等），所以用“同一段命令内出现 pr merge”来判断；gh.exe 与 git.exe 同样识别
  if (/\bgh(?:\.exe)?\b[^\n;&|]*\bpr\s+merge\b/.test(command) || /\bgh(?:\.exe)?\b[^\n]*\/pulls\/\d+\/merge/.test(command)) return 'merge';
  const bare = legacyStripQuoted(command);
  let kind = 'other';
  if (legacySkipsGitHooks(command)) kind = 'bypass';
  else if (new RegExp(LEGACY_GIT_PUSH.source).test(bare) || /\bgh(?:\.exe)?\b[^\n;&|]*\bpr\s+create\b/.test(bare)) kind = 'push';
  if (depth < 3) {
    const inner = /\b(?:bash|sh|zsh|pwsh|powershell|cmd)\s+(?:-c|-Command|\/c)\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)')/gi;
    let m;
    while ((m = inner.exec(command)) !== null) {
      const k = legacyClassify(m[1] ?? m[2] ?? '', depth + 1);
      if (RANK[k] > RANK[kind]) kind = k;
    }
  }
  return kind;
}
// ---------------------------- 旧判定结束 ----------------------------

/** 目标目录是否启用了轻量模式（mode=lite）；读不到配置时按 strict 处理，不静默放宽。 */
function isLiteMode(cwd) {
  try {
    return loadConfig(repoRoot(cwd)).mode === 'lite';
  } catch {
    return false;
  }
}

function main() {
  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    process.exit(0);
  }
  const command = String(input?.tool_input?.command ?? '');
  const kind = classify(command);
  if (kind === 'merge') {
    const session = input.cwd || process.cwd();
    if (isLiteMode(session)) process.exit(0);
    console.error(
      '拒绝：不得直接合并 PR。请用合并入口：node scripts/engineering/gate/merge.mjs <PR>' +
        '（核对 CI 在最终提交上全部通过、代码复审与一致性审记录后才合并；需 modules.gate.reviewFlow 为 pr，未启用的项目按项目约定的入口合并）。',
    );
    process.exit(2);
  }
  if (kind === 'bypass') {
    console.error(
      '拒绝推送：这条 git push 跳过了 git 钩子（--no-verify 或 core.hooksPath）。git 的 pre-push 钩子负责核对实际推送的引用' +
        '（推送的提交须是当前 HEAD 或已在基准分支里），跳过它，没过闸门的提交也推得出去。去掉 --no-verify / core.hooksPath 后重试；' +
        '确需跳过的，向用户说明，由用户决定并在终端里自己执行。',
    );
    process.exit(2);
  }
  if (kind === 'push') {
    // 核对命令实际推送所在的工作树（git -C、先行的 cd），不是会话目录：同一会话里从另一个工作树推送时，会话目录的状态与这次推送无关。
    // 目录说不准、不存在、不在仓库里或是别的仓库时退回会话目录（见 pushDirs、sameRepo）。
    const session = input.cwd || process.cwd();
    const dialects = input.tool_name === 'PowerShell' ? ['ps'] : input.tool_name === 'Bash' ? ['sh'] : DIALECTS;
    const dirs = [...new Set(pushDirs(command, session, dialects).map((d) => (sameRepo(d, session) ? d : session)))];
    for (const dir of dirs) {
      const r = spawnSync(process.execPath, [VERIFY], { cwd: dir, encoding: 'utf8' });
      if (r.error || r.status !== 0) {
        const detail = r.error ? `无法运行闸门：${r.error.message}` : (r.stdout || '') + (r.stderr || '');
        console.error(`拒绝推送：推送闸门未通过${dir === session ? '' : `（核对的是命令推送所在的工作树 ${dir}）`}。\n${detail}`);
        process.exit(2);
      }
    }
  }
  process.exit(0);
}

if (isMain(import.meta.url)) {
  try {
    main();
  } catch (e) {
    console.error(`推送钩子出错，已放行：${e.message}`);
    process.exit(0);
  }
}
