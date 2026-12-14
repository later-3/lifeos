#!/usr/bin/env node
/**
 * 案例取号（#108 · Task 0040）：把"人工扫一遍取下一个案例号"变成可执行命令。
 *
 * ## 为什么需要它
 *
 * 2026-12-14 实测人工取号错三次：architect 取 C453（扫了安装副本）、0019/0035 取 C423（已被占用）。
 * 根因相同：编号的"全局"是**所在分支的全局**，而人只会看一处（主区或安装副本）。
 *
 * ## 语义（architect 2026-12-14 三项拍板）
 *
 * - **全局号 = 仓库基线语义**：扫主仓当前分支 git 跟踪的全部 .md，**排除 AGENTS.md**（说明文件的示例
 *   编号不是案例），**只认标题行定义**（`^#{2,6} C<数字>`；正文里的「C431 已被占用」是引用，不算）。
 *   引用不计的原因：一句引用就能把上限抬到不存在的号，制造空号段。
 * - **Task 命名空间号（`C-<NNNN>-<n>`）= 运行数据语义（双仓扫）**：主仓 git 内 Task cases +
 *   家目录仓 `~/.lifeos` 的 Task cases（文件系统扫，不走 git）。实测 C-0035-1 只存在于家目录仓
 *   0035 Task 工作区，主仓 git grep C-0035 零命中——只扫主仓会取重复号。命名空间不计入全局，
 *   但默认输出里列出（否则会被误以为可占用）。
 * - **校准（找不到 = 工具坏了，exit 2，不许安静返回 0）**：
 *   通路校准：git 至少跟踪 1 个项目共享层的 cases 日期文件（.lifeos/projects/<项目>/cases/ 下）；
 *   结构校准：该范围内标题行定义 ≥ 1 条。
 *   （不锚定具体编号：实测 C001 只命中 AGENTS.md 示例、C431 会随时间漂移——锚定具体编号本身不可靠。）
 *
 * ## 用法
 *
 *   node scripts/case-number.mjs              # 全局最大 + 出处 + 下一个号 + 各组水位
 *   node scripts/case-number.mjs --task 0035  # 该 Task 命名空间的下一个号（如 C-0035-2）
 *
 * 退出码：0 正常；1 用法错误；2 校准失败（扫描范围或正则通路断了，人工核实仓库结构）。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** 全局编号定义：标题行（2–6 级）里的 `C<数字>`。拍板口径"标题行 = 定义"；级别放宽到 2–6，
 *  实测 `### C-0022-01`（readme-studio/MAINTAINING.md）也是定义形状，只认 `## ` 会漏。 */
const GLOBAL_DEF = /^#{2,6}\s+C(\d+)\b/gm;
/** Task 命名空间定义：标题行里的 `C-<4位Task号>-<序号>`。 */
const NS_DEF = /^#{2,6}\s+C-(\d{4})-(\d+)\b/gm;
/** Task cases 目录的路径形状（主仓 git 内带 `.lifeos/` 前缀；home 仓以 ~/.lifeos 为根）。
 *  含未合并工作区：Task 自己的 home 检出（tasks/<T>/home/agents/…/tasks/<T>/cases/）里已写下的定义
 *  同样算"实际使用过"——不扫到就会取重复号（#108 教训：0019/0035 撞的 C423 就是这样丢的）。 */
const TASK_CASES_RE = /^(?:\.lifeos\/)?agents\/[^/]+\/projects\/[^/]+\/features\/[^/]+\/tasks\/([^/]+)\/cases\/[^/]+\.md$/;

const argv = process.argv.slice(2);
const taskFlag = (() => {
  const i = argv.indexOf("--task");
  return i === -1 ? undefined : argv[i + 1];
})();
if (taskFlag !== undefined && !/^\d{4}$/.test(taskFlag)) {
  console.error(`✗ --task 需要 4 位编号（如 --task 0035），收到：${taskFlag}`);
  process.exit(1);
}

function fail2(message) {
  console.error(`✗ 校准失败（exit 2）：${message}`);
  console.error("  这是工具坏了或仓库结构变了——人工核实后再用，不许凭空取号。");
  process.exit(2);
}

const repoRoot = (() => {
  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  } catch {
    return fail2("当前目录不在 git 仓内（取号的基线语义依赖主仓 git 内容）");
  }
})();
const homeRoot = process.env.LIFEOS_HOME ?? join(homedir(), ".lifeos");
const headBranch = (() => {
  try {
    const head = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
    const branch = execFileSync("git", ["branch", "--show-current"], { cwd: repoRoot, encoding: "utf8" }).trim();
    return { head, branch };
  } catch {
    return fail2(`主仓 ${repoRoot} 没有任何提交（无 HEAD）——基线语义无从谈起，先提交再取号`);
  }
})();

/** git 跟踪的 .md（排除 AGENTS.md），相对 repoRoot。 */
function trackedMdFiles() {
  const out = execFileSync("git", ["ls-files", "*.md"], { cwd: repoRoot, encoding: "utf8" });
  return out.split("\n").filter((f) => f !== "" && !f.endsWith("AGENTS.md"));
}

// ---- 全局号（主仓基线语义）----
const files = trackedMdFiles();

// 校准一（通路）：主仓必须跟踪 ≥1 个项目共享层 cases 日期文件。
const projectCasesFiles = files.filter((f) => /^\.lifeos\/projects\/[^/]+\/cases\/[^/]+\.md$/.test(f));
if (projectCasesFiles.length === 0) {
  fail2(`git ls-files 里没有任何 .lifeos/projects/*/cases/*.md（主仓 ${repoRoot}）——扫描范围是空的`);
}

// 逐文件收集全局定义（带 file:line 出处）。
const globalDefs = []; // {file, line, num}
const nsDefsRepo = []; // 主仓 Task 命名空间定义 {file, line, task, n}
for (const file of files) {
  const lines = readFileSync(join(repoRoot, file), "utf8").split("\n");
  lines.forEach((text, index) => {
    GLOBAL_DEF.lastIndex = 0;
    const globalMatch = GLOBAL_DEF.exec(text);
    if (globalMatch !== null) globalDefs.push({ file, line: index + 1, num: Number(globalMatch[1]) });
    if (TASK_CASES_RE.test(file)) {
      NS_DEF.lastIndex = 0;
      const nsMatch = NS_DEF.exec(text);
      if (nsMatch !== null) nsDefsRepo.push({ file, line: index + 1, task: nsMatch[1], n: Number(nsMatch[2]) });
    }
  });
}

// 校准二（结构）：项目共享层 cases 里必须有 ≥1 条标题行定义。
const projectCaseDefs = globalDefs.filter((d) => projectCasesFiles.includes(d.file));
if (projectCaseDefs.length === 0) {
  fail2(`.lifeos/projects/*/cases/*.md（${projectCasesFiles.length} 个文件）里没有任何 ^#{2,6} C<数字> 标题定义——正则或文件形状变了`);
}

const globalMax = globalDefs.reduce((max, d) => (d.num > max.num ? d : max), globalDefs[0]);

// ---- home 仓的 Task 命名空间（运行数据语义，文件系统扫）----
function homeTaskCasesFiles() {
  const base = join(homeRoot, "agents");
  if (!existsSync(base)) return [];
  const out = [];
  const pushCases = (relBase, fullCasesDir, taskDirName) => {
    for (const name of readdirSync(fullCasesDir)) {
      if (name.endsWith(".md")) {
        out.push({
          rel: `${relBase}/cases/${name}`,
          full: join(fullCasesDir, name),
          taskHint: taskDirName,
          fromWorkspace: relBase.includes("/home/"),
        });
      }
    }
  };
  const walkTasks = (featureFull, relPrefix) => {
    const tasksDir = join(featureFull, "tasks");
    if (!existsSync(tasksDir)) return;
    for (const task of readdirSync(tasksDir)) {
      const taskFull = join(tasksDir, task);
      if (!statSync(taskFull).isDirectory()) continue;
      const casesDir = join(taskFull, "cases");
      if (existsSync(casesDir) && statSync(casesDir).isDirectory()) {
        pushCases(`${relPrefix}/tasks/${task}`, casesDir, task);
      }
      // 未合并工作区：tasks/<T>/home/agents/<a>/…/projects/<p>/features/<f>/tasks/<T2>/cases/
      // （0035 的 C-0035-1 就在这样的未合并检出里，不扫到会取重复号）
      const wsHome = join(taskFull, "home", "agents");
      if (existsSync(wsHome)) {
        for (const agent of readdirSync(wsHome)) {
          const wsProjects = join(wsHome, agent, "projects");
          if (!existsSync(wsProjects)) continue;
          for (const project of readdirSync(wsProjects)) {
            walkFeatures(join(wsProjects, project), `${relPrefix}/tasks/${task}/home/agents/${agent}/projects/${project}`);
          }
        }
      }
    }
  };
  const walkFeatures = (projectFull, relPrefix) => {
    const featuresDir = join(projectFull, "features");
    if (!existsSync(featuresDir)) return;
    for (const feature of readdirSync(featuresDir)) {
      const featureFull = join(featuresDir, feature);
      if (statSync(featureFull).isDirectory()) walkTasks(featureFull, `${relPrefix}/features/${feature}`);
    }
  };
  for (const agent of readdirSync(base)) {
    const projectsDir = join(base, agent, "projects");
    if (!existsSync(projectsDir)) continue;
    for (const project of readdirSync(projectsDir)) {
      walkFeatures(join(projectsDir, project), `agents/${agent}/projects/${project}`);
    }
  }
  return out;
}

const nsDefsHome = [];
if (existsSync(homeRoot)) {
  for (const { rel, full } of homeTaskCasesFiles()) {
    const lines = readFileSync(full, "utf8").split("\n");
    lines.forEach((text, index) => {
      NS_DEF.lastIndex = 0;
      const match = NS_DEF.exec(text);
      if (match !== null) nsDefsHome.push({ file: rel, line: index + 1, task: match[1], n: Number(match[2]) });
    });
  }
}

// ---- 输出 ----
if (taskFlag !== undefined) {
  const used = [...nsDefsRepo, ...nsDefsHome].filter((d) => d.task === taskFlag);
  console.log(`Task ${taskFlag} 命名空间（扫描根：主仓 ${repoRoot} + home ${homeRoot}）：`);
  if (used.length === 0) {
    console.log(`  未发现已用号（主仓 ${nsDefsRepo.length} 条 / home ${nsDefsHome.length} 条命名空间定义里都没有 ${taskFlag}）`);
  } else {
    const maxUsed = used.reduce((max, d) => (d.n > max.n ? d : max), used[0]);
    console.log(`  最大已用：C-${taskFlag}-${maxUsed.n}（${maxUsed.file}:${maxUsed.line}）`);
  }
  const next = used.length === 0 ? 1 : used.reduce((max, d) => Math.max(max, d.n), 0) + 1;
  console.log(`下一个：C-${taskFlag}-${next}`);
  process.exit(0);
}

console.log(`扫描根：全局号 = 主仓 ${repoRoot}（分支 ${headBranch.branch || "(detached)"} @ ${headBranch.head}，git 已跟踪 .md，排除 AGENTS.md）`);
console.log(`        Task 号 = 主仓 + home ${homeRoot}${existsSync(homeRoot) ? "" : "（home 不存在，本轮只扫了主仓）"}`);
console.log("扫描口径：只认标题行定义（^#{2,6} C<数字> / C-<task>-<n>），正文引用不计入。");
console.log("扫描范围（当前分支 git 已跟踪的 .md）：");
{
  const projectIds = [...new Set(files.map((f) => /^\.lifeos\/projects\/([^/]+)\/cases\/[^/]+\.md$/.exec(f)?.[1]).filter(Boolean))];
  for (const pid of projectIds) {
    const defs = globalDefs.filter((d) => d.file.startsWith(`.lifeos/projects/${pid}/cases/`));
    const top = defs.reduce((max, d) => (d.num > max.num ? d : max), { num: -1, file: "", line: 0 });
    console.log(`  ${`.lifeos/projects/${pid}/cases/*.md`.padEnd(42)} → ${top.num < 0 ? "—（无定义）" : `最大 C${top.num}（${top.file.split("/").pop()}:${top.line}）`}`);
  }
  const agentDefs = globalDefs.filter((d) => /^\.lifeos\/agents\/[^/]+\/projects\/[^/]+\/cases\/[^/]+\.md$/.test(d.file));
  const agentTop = agentDefs.reduce((max, d) => (d.num > max.num ? d : max), { num: -1, file: "", line: 0 });
  console.log(`  ${".lifeos/agents/*/projects/*/cases/*.md".padEnd(42)} → ${agentTop.num < 0 ? "—（无定义）" : `最大 C${agentTop.num}（${agentTop.file.split("/").pop()}:${agentTop.line}）`}`);
}
const nsTopRepo = nsDefsRepo.reduce((max, d) => ((d.task === max.task ? d.n > max.n : d.task > max.task) ? d : max), { task: "0000", n: 0, file: "", line: 0 });
const nsTopHome = nsDefsHome.reduce((max, d) => ((d.task === max.task ? d.n > max.n : d.task > max.task) ? d : max), { task: "0000", n: 0, file: "", line: 0 });
console.log(`  agents/*/…/tasks/*/cases/*.md（Task 命名空间，不计入全局）`);
console.log(`      主仓最大 C-${nsTopRepo.task}-${nsTopRepo.n}${nsTopRepo.file ? `（${nsTopRepo.file.split("/").slice(-4).join("/")}）` : "（无定义）"}`);
console.log(`      home 最大 C-${nsTopHome.task}-${nsTopHome.n}${nsTopHome.file ? `（${nsTopHome.file.split("/").slice(-4).join("/")}）` : "（无定义）"}`);
console.log(`全局最大：C${globalMax.num}（${globalMax.file}:${globalMax.line}）→ 下一个：C${globalMax.num + 1}`);
