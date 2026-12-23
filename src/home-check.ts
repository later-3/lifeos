// 家目录结构校验（协议 §5、§6；`pnpm home:check`）：Life OS 生成或安装出来的结构是否符合协议。
// 只读、不修改任何文件；错误 = 不符合协议，警告 = 需要人看一眼。
//
// 两条形态前提（协议 §3.7，2026-11-12 起是默认形态，不是可选项）：
// 1. **Task 的文档在工作区里**：`<taskDir>/home/agents/<a>/projects/<p>/tasks/<NNNN-x>/`，
//    主区 `<taskDir>/` 只剩 `home/`、`repo/` 两个挂载点与 `evidence/`。所以读 Task 一律先穿透
//    （`taskDocRootOf`，与业务层同一份判定），另加主区那份 `evidence/`。
// 2. **工作区与外部检出不是协作层**：它们有自己的目录结构，逐目录要求 AGENTS.md 会把别人的仓库
//    当成违规。判据是「协议保留名 ∪ 结构事实（`.git` / `.lifeos-worktree.json`）」，不是一张
//    今天恰好凑齐的名字清单——2026-11-19 实测：只按名字跳过时，一个历史 `worktree/`
//    让 check 报了 195 条假错误，而挂载点自身仍被要求说明文件（再 24 条）。
import { readdir, readFile, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { join, relative } from "node:path";
import { MARKER_FILE } from "./task-worktree.ts";
import { scanConflictMarkers } from "./conflict-markers.ts";
import { isWorktreeMount } from "./worktree-mount.ts";
import { taskDocRootOf, type TaskScope } from "./task-doc-path.ts";
import { planHomeSync } from "./home-sync.ts";
import { agentKindOf } from "./agents.ts";
import { TEMPLATE_DIR } from "./home.ts";

/** git 子进程封装：失败（非仓/无 git）返回空串，由调用方降级处理。 */
const gitOut = (args: string[], cwd: string): Promise<string> =>
  new Promise((resolve) => { execFile("git", args, { cwd }, (error, stdout) => resolve(error ? "" : String(stdout))); });

export type HomeCheckReport = { errors: string[]; warnings: string[]; checked: number };

const TASK_TYPES = new Set(["daily", "development", "general", "troubleshooting"]);
/** Task 子树内需要说明文件的「协议层目录」白名单（#141 · 0042 v2）。
 *  A 类收窄 v1 整棵删递归被 T6 活性拦下：cases/knowledge/todo/tools 的说明书要求是
 *  协议 §5.2 对层目录的规定，不能连着删掉。任意过程目录（evidence/、staging/、devices/…）不要求。
 *  phases/ 按协议算层目录（任务的阶段文档层），纳入白名单（architect 确认）。 */
const TASK_LAYER_DIRS = ["specs", "cases", "knowledge", "tools", "todo", "phases"];
/** F 历史豁免截止日（#141 · 0042）：骨架检查只对创建日期 ≥ 此日的 Task 生效。
 *  2026-12-01 是规则生效日（architect 2026-12-15 拍板）——四次复犯整改（0040 规范进模板 12-14、
 *  0041 门禁 12-15）之后，结构要求才是「有机器门禁的现行规则」；之前的 Task 是旧约定产物，
 *  补历史文档没有价值，反而污染 git 历史。 */
const STRUCTURE_CHECK_SINCE = "2026-12-01";
const LEGACY_HARNESS = ["flywheel.md", "memory.md", "concept-space.md", "concept-space", "cases"];
const DATE_FILE = /^\d{4}-\d{2}-\d{2}\.md$/;
const TASK_DIR = /^(\d{4})-.+$/;

/** 过程资料：自身要说明文件（协议 §5.2），内部不递归（里面是外部克隆、截图、原始输出、探针脚本）。 */
const MATERIAL_DIR_NAMES = new Set(["evidence", "refs", "shots", "probe"]);
/** 依赖与生成物：不是协作层，逐目录要求说明文件只会把别人的构件树翻一遍（与遍历类工具的默认忽略一致）。 */
const GENERATED_DIR_NAMES = new Set(["node_modules", "__pycache__"]);

async function isDir(path: string): Promise<boolean> {
  return stat(path).then((info) => info.isDirectory(), () => false);
}

/** 目录内所有文件（递归）的最新 mtime（ISO）；目录为空/不存在 → undefined。
 *  #139 验收 b：缺 task.md 的 Task 无法用日期字段判新旧，改用目录活跃度（最新文件写入时间）。 */
async function newestMtimeIso(dir: string): Promise<string | undefined> {
  let newest: number | undefined;
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
      const child = join(current, entry.name);
      if (entry.isDirectory()) await walk(child);
      else {
        const mtime = await stat(child).then((info) => info.mtimeMs, () => undefined);
        if (mtime !== undefined && (newest === undefined || mtime > newest)) newest = mtime;
      }
    }
  };
  await walk(dir);
  return newest === undefined ? undefined : new Date(newest).toISOString();
}
async function isFile(path: string): Promise<boolean> {
  return stat(path).then((info) => info.isFile(), () => false);
}
async function exists(path: string): Promise<boolean> {
  return stat(path).then(() => true, () => false);
}
async function readJsonFile(path: string): Promise<Record<string, unknown> | undefined> {
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return undefined; }
}
async function subdirs(path: string): Promise<string[]> {
  return (await readdir(path, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
    .map((entry) => entry.name)
    .sort();
}

/** 这个目录是不是「从别处来的检出」（git 仓或本项目的 Task 工作区）——不是协作层。 */
async function isForeignCheckout(dir: string): Promise<boolean> {
  return (await isFile(join(dir, MARKER_FILE))) || (await exists(join(dir, ".git")));
}

/**
 * 每个目录都必须有 AGENTS.md（协议 §5.2）；从 `root` 往下递归。三类子目录不按家目录结构查（协议 §3.7）：
 *
 * - **不是协作层**（`home/`、`repo/`、历史 `worktree/`、任何 git 检出）：**自身也不要**说明文件、不进去。
 *   它们是外部仓库的检出，`home/` 里甚至是整份家目录副本——进去等于把家目录再查一遍。
 * - **过程资料**（`evidence/`、`refs/`、`shots/`）：**自身要**说明文件，但不进去。
 * - **依赖与生成物**（`node_modules/` 等）：不进去，也不要求说明文件。
 *
 * `owned`（绝对路径）里的目录由调用方负责，这里整棵跳过：Task 目录的文档在工作区里，
 * 由 `checkTask` 按穿透后的读根检查，在这里再查一次只会重复报错。
 */
async function requireNotes(
  home: string,
  root: string,
  errors: string[],
  counter: { n: number },
  owned: ReadonlySet<string> = new Set(),
): Promise<void> {
  for (const name of await subdirs(root)) {
    const dir = join(root, name);
    if (owned.has(dir)) continue;
    if (GENERATED_DIR_NAMES.has(name)) continue;
    // 挂载点判定只有一处（`worktree-mount.ts`，Task 0004 · P1）：只认"路径本身是挂载点"，
    // **不认"在挂载点里面"**——后者会把整棵子树跳过，真阳性静默消失。
    if (isWorktreeMount(dir) || await isForeignCheckout(dir)) continue;
    counter.n += 1;
    const note = join(dir, "AGENTS.md");
    if (!await isFile(note)) errors.push(`缺少说明文件 AGENTS.md：${relative(home, dir)}/`);
    else {
      const text = await readFile(note, "utf8").catch(() => "");
      if (text.trim() === "") errors.push(`说明文件为空：${relative(home, dir)}/AGENTS.md`);
    }
    if (MATERIAL_DIR_NAMES.has(name)) continue;
    await requireNotes(home, dir, errors, counter, owned);
  }
}

/** `必需文档` 是人写的字段：剥掉装饰（`**`）与句尾批注（`（…）`，如「phases/（P1 已收口）」），只留路径。 */
function requiredDocPathOf(item: string): string {
  return item.replaceAll("**", "").replace(/(（[^）]*）)+\s*$/, "").trim();
}

/**
 * 检查一个 Task（协议 §3.7、§6）。
 *
 * 读文档一律走 `doc`（`taskDocRootOf`：有工作区就是工作区里那份）；`evidence/` 不进版本控制、
 * 只存在于主区，所以「必需文档」在两个根上都认——只认一个会漏报，或逼人把证据挪进工作区。
 * 返回 `type`（默认 Task 计数用）——读不到 `task.md` 时返回 undefined，那条错误已经报出去了。
 */
async function checkTask(
  home: string,
  dir: string,
  scope: TaskScope,
  errors: string[],
  warnings: string[],
  counter: { n: number },
): Promise<{ type: string; isDefault: boolean } | undefined> {
  const dirName = relative(join(home), dir).split("/").pop() ?? "";
  const doc = await taskDocRootOf(dir, scope, dirName);
  const docRel = relative(home, doc);
  const taskMd = join(doc, "task.md");
  if (!await isFile(taskMd)) {
    // #141 · 0042：新建 Task 也可能缺 task.md（日期本来就在 task.md 里，此时无法用日期豁免）——
    // 改用 **Task 目录内最新文件的 mtime** 判活跃度：mtime ≥ 截止 → 红（活跃的新 Task 却连 task.md 都没有）；
    // 否则 → 待清理 warning（历史残留）。mtime 在这里只当「目录活跃度」用，不做两侧内容比较。
    const newest = await newestMtimeIso(dir);
    if (newest !== undefined && Date.parse(newest) >= Date.parse(STRUCTURE_CHECK_SINCE)) {
      errors.push(`活跃的 Task 缺少 task.md（目录内最新文件 ${newest.slice(0, 10)}，截止 ${STRUCTURE_CHECK_SINCE} 之后）：${docRel}/ —— 补上 task.md，或确认是残留后删除目录`);
    } else {
      warnings.push(`待清理：Task 缺少 task.md（无法判创建日期，已跳过骨架检查）：${docRel}/`);
    }
    return undefined;
  }
  const text = await readFile(taskMd, "utf8");
  const field = (label: string): string | undefined => {
    const line = text.split("\n").find((candidate) => candidate.startsWith(`${label}：`) || candidate.startsWith(`${label}:`));
    return line === undefined ? undefined : line.slice(line.indexOf(label) + label.length + 1).trim();
  };
  const id = field("ID");
  const dirId = TASK_DIR.exec(dirName)?.[1];
  if (id === undefined) errors.push(`task.md 缺少 ID 字段：${docRel}/task.md`);
  else if (id !== dirId) errors.push(`task.md 的 ID（${id}）与目录编号（${dirId}）不一致：${docRel}/`);
  const type = field("类型") ?? "";
  if (!TASK_TYPES.has(type)) errors.push(`task.md 的类型 "${type}" 不在 ${[...TASK_TYPES].join("/")} 之内：${docRel}/task.md`);
  // F 历史豁免（#141 · 0042）：骨架检查只对「日期 ≥ 截止日」的 Task 生效——截止日之前的 Task 是
  // 规则生效前的产物（规则生效日 2026-12-01，architect 拍板；之前补历史文档没有价值，反而污染历史）。
  // daily 类型不适用豁免：默认 Task 按天分片本就不写日期字段（模板 0001 实测），不能因此漏检。
  const dateField = field("日期");
  const exempt = type !== "daily"
    && dateField !== undefined
    && dateField.slice(0, 10) < STRUCTURE_CHECK_SINCE;
  if (dateField === undefined && type !== "daily") {
    warnings.push(`待清理：task.md 没有「日期」字段，无法判是否适用历史豁免，已跳过骨架检查：${docRel}/task.md`);
  }
  if (!exempt) {
  // 共同结构（协议 §5.1）
  for (const file of ["AGENTS.md", "concept-space.md", "flywheel.md"]) {
    if (!await isFile(join(doc, file))) errors.push(`Task 缺少 ${file}：${docRel}/`);
  }
  for (const sub of ["specs", "cases", "knowledge", "tools", "todo"]) {
    if (!await isDir(join(doc, sub))) errors.push(`Task 缺少 ${sub}/：${docRel}/`);
  }
  // 类型决定的日志（协议 §3.8）
  const hasLog = await isFile(join(doc, "log.md"));
  const hasDaily = await isDir(join(doc, "daily"));
  if (type === "daily") {
    if (!hasDaily) errors.push(`日常 Task 缺少 daily/：${docRel}/`);
    if (hasLog) warnings.push(`日常 Task 不应有 log.md（日志就是 daily/）：${docRel}/log.md`);
    const shards = (await readdir(join(doc, "daily")).catch(() => [] as string[])).filter((name) => name !== "AGENTS.md");
    for (const shard of shards) if (!DATE_FILE.test(shard)) errors.push(`daily/ 分片名应为 YYYY-MM-DD.md：${docRel}/daily/${shard}`);
    if (field("日期") !== undefined) warnings.push(`默认 Task 不应写"日期"字段（按天分片）：${docRel}/task.md`);
  } else {
    if (type === "development" && !hasLog) errors.push(`开发类 Task 缺少 log.md：${docRel}/`);
    if (type === "general" && hasLog) warnings.push(`普通类 Task 没有 log.md 的约定，这里多出了 log.md：${docRel}/`);
    if (hasDaily) warnings.push(`非日常 Task 不应有 daily/：${docRel}/`);
    const required = (field("必需文档") ?? "").split("·").map(requiredDocPathOf).filter((item) => item !== "");
    for (const item of required) {
      // 文档树（工作区优先）与主区都认：`evidence/` 这类不进版本控制的只在主区。
      const root = await exists(join(doc, item)) ? doc : dir;
      const ok = item.endsWith("/") ? await isDir(join(root, item)) : await isFile(join(root, item));
      if (!ok) errors.push(`必需文档缺失：${relative(home, root)}/${item}`);
    }
  }
    // A 类收窄 v2（#141 · 0042）：Task 子树只对「协议层目录」要求说明文件（白名单判定，不整棵递归）——
    // v1 整棵删递归被 T6 活性拦下（worktree-mount.test.mjs T6）：cases/knowledge/todo/tools 的说明书
    // 要求是协议 §5.2 对层目录的规定，不能连着删掉。任意过程目录（evidence/、staging/、devices/…）
    // 不要求（真机 191 条噪声的来源）。phases/ 按协议算层目录，纳入白名单。目录存在才查。
    // 白名单也在豁免块内：历史豁免的 Task 连白名单一起跳过（「只查日期≥截止的 Task」）。
    for (const root of doc !== dir ? [doc, dir] : [doc]) {
      for (const layer of TASK_LAYER_DIRS) {
        const layerDir = join(root, layer);
        if (await isDir(layerDir) && !await isFile(join(layerDir, "AGENTS.md"))) {
          errors.push(`缺少说明文件 AGENTS.md：${relative(home, layerDir)}/`);
        }
      }
    }
  } // F 历史豁免闭合（含 A 白名单）：截止日前的 Task 跳过以上全部检查
  counter.n += 1;
  return { type, isDefault: type === "daily" };
}

/** 检查 specs/index.json 的条目都指向存在的正文（协议 §3.3）。 */
async function checkSpecIndex(home: string, root: string, errors: string[]): Promise<void> {
  const indexPath = join(root, "specs", "index.json");
  if (!await isFile(indexPath)) return;
  const data = await readJsonFile(indexPath);
  if (data === undefined) { errors.push(`specs/index.json 不是合法 JSON：${relative(home, indexPath)}`); return; }
  const specs = Array.isArray(data.specs) ? data.specs as Array<{ path?: unknown }> : [];
  for (const spec of specs) {
    if (typeof spec.path !== "string") { errors.push(`specs 条目缺少 path：${relative(home, indexPath)}`); continue; }
    if (!await isFile(join(root, "specs", spec.path))) errors.push(`规范索引指向不存在的正文：${relative(home, join(root, "specs", spec.path))}`);
  }
}

/**
 * 校验家目录结构（协议 §5、§6）。
 *
 * `options.templateRoot`（缺省 `process.cwd()/.lifeos`，即仓根模板）：给了且存在时，额外跑
 * 「只在安装副本存在」的门禁（#139 · 0041）：同步范围（interaction-harness/ 与 projects/<pid>/specs/，
 * 复用 home-sync 的同一份范围判定）里 home 有、模板没有的文件 → 报错。那些文件在模板里不存在，
 * 下一次 `home:sync --apply` 会被模板整树覆盖掉（src/home-sync.ts:118/133）——写错层的条文会被静默回滚。
 * 按**路径**不比内容：模板改了还没 sync（内容不同）是正常态，不归这里管。
 * 模板根不存在（在仓外跑）→ 跳过该段并 warning（门禁失效要可见）。
 */
export async function checkHome(home: string, options: { templateRoot?: string } = {}): Promise<HomeCheckReport> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const counter = { n: 0 };
  if (!await isDir(home)) {
    // #139：CI / 他人机器上家目录还没装 → 跳过（不算失败），但跳过本身要可见。
    warnings.push(`家目录不存在，跳过结构检查：${home}`);
    return { errors, warnings, checked: 0 };
  }

  // 运行数据目录（程序写入、不入库）同样要有说明文件（协议 §5.2）：存在才检查，不存在不报错。
  // `backup/` 是 P3′（lifeos_snapshot）的落点：工具首次写它时会自己补说明文件。
  for (const runtime of ["logs", "state", "media", "backup"]) {
    const dir = join(home, runtime);
    if (!await isDir(dir)) continue;
    counter.n += 1;
    if (!await isFile(join(dir, "AGENTS.md"))) errors.push(`缺少说明文件 AGENTS.md：${runtime}/（运行数据目录）`);
  }

  // 协议目录
  const harness = join(home, "interaction-harness");
  for (const file of ["protocol.md", "AGENTS.md"]) {
    if (!await isFile(join(harness, file))) errors.push(`协议目录缺少 ${file}`);
  }
  for (const type of TASK_TYPES) {
    if (!await isFile(join(harness, "task-types", type, "template.json"))) errors.push(`协议默认任务类型缺少模板：task-types/${type}/template.json`);
    if (!await isFile(join(harness, "task-types", type, "AGENTS.md"))) errors.push(`协议默认任务类型缺少规则：task-types/${type}/AGENTS.md`);
  }
  for (const name of ["layer-shared", "layer-agent", "layer-project", "layer-user", "layer-user-project", "users", "task", "specs", "concept-space", "flywheel", "features", "docs"]) {
    if (!await isFile(join(harness, "skeleton", `${name}.md`))) errors.push(`协议目录缺少骨架模板：skeleton/${name}.md`);
  }
  for (const legacy of LEGACY_HARNESS) {
    if (await isFile(join(harness, legacy)) || await isDir(join(harness, legacy))) errors.push(`协议目录里有旧结构残留（应移到共享 workspace）：interaction-harness/${legacy}`);
  }

  // 共享层：共享 workspace 与共享项目（#141 · 0042 D 收窄：只查模板里存在的 pid——
  // 模板里没有的 pid 是用户自建项目，不受模板结构约束；不拦，但列 warning 可见）
  const projectsRoot = join(home, "projects");
  const templateRoot = options.templateRoot ?? join(process.cwd(), TEMPLATE_DIR);
  const templateProjectIds = new Set(await subdirs(join(templateRoot, "projects")));
  const templateGate = await isDir(templateRoot);
  for (const pid of await subdirs(projectsRoot)) {
    const dir = join(projectsRoot, pid);
    if (templateGate && !templateProjectIds.has(pid)) {
      warnings.push(`projects/${pid}/ 是模板外项目（用户自建），结构不按模板检查`);
      continue;
    }
    const manifest = await readJsonFile(join(dir, "project.json"));
    if (manifest === undefined) { errors.push(`共享层缺少 project.json：projects/${pid}/`); continue; }
    if (manifest.id !== pid) errors.push(`project.json 的 id（${String(manifest.id)}）与目录（${pid}）不一致：projects/${pid}/`);
    if (pid === "workspace" && manifest.path !== undefined) errors.push("共享 workspace 的 project.json 不应有 path");
    if (pid !== "workspace" && typeof manifest.path !== "string") errors.push(`共享项目缺少 path：projects/${pid}/project.json`);
    if (await isDir(join(dir, "daily"))) errors.push(`共享层不应有 daily/（日志在 Task 里）：projects/${pid}/daily`);
    for (const file of ["AGENTS.md", "flywheel.md", "concept-space.md"]) {
      if (!await isFile(join(dir, file))) errors.push(`共享层缺少 ${file}：projects/${pid}/`);
    }
    for (const sub of ["specs", "cases", "knowledge", "tools", "todo", "memory", "task-types"]) {
      if (!await isDir(join(dir, sub))) errors.push(`共享层缺少 ${sub}/：projects/${pid}/`);
    }
    await checkSpecIndex(home, dir, errors);
    counter.n += 1;
  }
  // D 收窄（#141）：模板外 pid 的项目目录整棵跳过说明文件检查（同上口径，可见不拦）。
  const nonTemplatePids = new Set<string>();
  for (const pid of await subdirs(projectsRoot)) {
    if (templateGate && !templateProjectIds.has(pid)) nonTemplatePids.add(join(projectsRoot, pid));
  }
  await requireNotes(home, projectsRoot, errors, counter, nonTemplatePids);

  // Agent 本身与 Agent × 项目
  const agentsRoot = join(home, "agents");
  for (const id of await subdirs(agentsRoot)) {
    const agentDir = join(agentsRoot, id);
    const agent = await readJsonFile(join(agentDir, "agent.json"));
    if (agent === undefined) { errors.push(`Agent 缺少 agent.json：agents/${id}/`); continue; }
    if (agent.id !== id) errors.push(`agent.json 的 id（${String(agent.id)}）与目录（${id}）不一致`);
    /*
     * 人实体（T1 · 0060，`kind:"human"`）**不按 AI 模板查**：它只有 agent.json（T1 的边界；
     * `identity.md` / `AGENTS.md` / `tools` / `memory` / `projects` 都是 AI 的骨架，人的会话骨架归 T2）。
     * 未知 kind 值仍按 AI 查（`agentKindOf` 只认字面 human）——写错了会在这里暴露。
     */
    if (agentKindOf(agent) !== "ai") { counter.n += 1; continue; }
    if (!await isFile(join(agentDir, "identity.md"))) errors.push(`Agent 缺少 identity.md：agents/${id}/`);
    if (await isFile(join(agentDir, "project.json"))) errors.push(`Agent 本身不应有 project.json：agents/${id}/`);
    if (await isDir(join(agentDir, "daily"))) errors.push(`Agent 本身不应有 daily/：agents/${id}/daily`);
    if (!await isFile(join(agentDir, "AGENTS.md"))) errors.push(`Agent 本身缺少 AGENTS.md：agents/${id}/`);
    for (const sub of ["tools", "memory"]) {
      if (!await isDir(join(agentDir, sub))) errors.push(`Agent 本身缺少 ${sub}/：agents/${id}/`);
    }
    const defaultProject = typeof agent.defaultProjectId === "string" ? agent.defaultProjectId : "workspace";
    if (!await isDir(join(agentDir, "projects", defaultProject))) errors.push(`默认项目目录不存在：agents/${id}/projects/${defaultProject}/`);
    counter.n += 1;

    for (const pid of await subdirs(join(agentDir, "projects"))) {
      const pdir = join(agentDir, "projects", pid);
      const rel = `agents/${id}/projects/${pid}`;
      if (await isFile(join(pdir, "project.json"))) errors.push(`Agent × 项目不应有 project.json（身份只在共享层）：${rel}/`);
      if (await isDir(join(pdir, "daily"))) errors.push(`Agent × 项目不应有 daily/（日志在默认 Task 里）：${rel}/daily`);
      for (const file of ["AGENTS.md", "flywheel.md", "concept-space.md"]) {
        if (!await isFile(join(pdir, file))) errors.push(`Agent × 项目缺少 ${file}：${rel}/`);
      }
      for (const sub of ["specs", "cases", "knowledge", "tools", "todo", "memory", "task-types", "sessions"]) {
        if (!await isDir(join(pdir, sub))) errors.push(`Agent × 项目缺少 ${sub}/：${rel}/`);
      }
      await checkSpecIndex(home, pdir, errors);
      // 任务：编号连续、类型合法、默认 Task 恰好一个。Task 目录由 checkTask 负责，
      // 所以 `requireNotes` 那趟要把它们整棵跳过（否则同一个 Task 会被查两遍、报两遍）。
      //
      // 两个位置都算（协议 §6.5 + 迁移窗口）：
      // - 正式：`feature/<fid>/tasks/<NNNN-*>`
      // - 旧位置：`tasks/<NNNN-*>`（未搬走的存量 Task）
      const scope: TaskScope = { agentId: id, projectId: pid };
      const taskDirs = new Set<string>();
      let defaults = 0;
      const scanTasks = async (tasksDir: string, where: string): Promise<void> => {
        for (const name of await subdirs(tasksDir)) {
          if (!TASK_DIR.test(name)) { errors.push(`Task 目录名应为 NNNN-标题：${where}/${name}`); continue; }
          taskDirs.add(join(tasksDir, name));
          const info = await checkTask(home, join(tasksDir, name), scope, errors, warnings, counter);
          if (info?.isDefault) defaults += 1;
        }
      };
      const hasFeatureLayer = await isDir(join(pdir, "features"));
      if (hasFeatureLayer) {
        for (const fid of await subdirs(join(pdir, "features"))) {
          const fdir = join(pdir, "features", fid);
          const fret = `agents/${id}/projects/${pid}/feature/${fid}`;
          if (!await isFile(join(fdir, "feature.json"))) errors.push(`feature 缺少 feature.json：${fret}/`);
          taskDirs.add(fdir);
          await scanTasks(join(fdir, "tasks"), `${fret}/tasks`);
        }
      }
      const legacyTasksDir = join(pdir, "tasks");
      const hasLegacy = await isDir(legacyTasksDir);
      if (hasLegacy) await scanTasks(legacyTasksDir, `${rel}/tasks`);
      // 默认 Task 的判定：有 feature 层时允许在 `f-default/tasks/` 里；否则仍在旧位置。
      if (!hasFeatureLayer && !hasLegacy) errors.push(`Agent × 项目缺少 tasks/（或 feature/<fid>/tasks/）：${rel}/`);
      if (defaults === 0) errors.push(`Agent × 项目缺少默认 Task（类型 daily）：${rel}/`);
      if (defaults > 1) errors.push(`默认 Task 应只有一个，现在有 ${defaults} 个：${rel}/`);
      await requireNotes(home, pdir, errors, counter, taskDirs);
    }
  }
  // 用户层（协议 §4.2.1、§5.1 · Task 0035）：用户是使用者本人，有自己的项目空间，但**没有对话能力**。
  // 口径：`users/` 下每个 `<uid>/` 都要有实体与结构；`projects/<pid>/` 必须与全局项目**逐项对得上**。
  // “零假阳性”的判据是“报的都是真缺”：现状（只有 `user.json`）会报缺 AGENTS.md / 缺 projects/ / 缺 workspace/
  // —— 那三条都是真的缺（Task 0035 已经一次迁移补上），不是误报。
  const usersRoot = join(home, "users");
  // 容器自身的说明文件（协议 §5.2「建目录即写说明」）。模板里有 `.lifeos/users/AGENTS.md`，
  // 所以安装后应当就在；缺了要报 —— 否则它会成为"没人校验的一处口径"（2026-11-24 复核 P2-3）。
  if (await isDir(usersRoot)) {
    counter.n += 1;
    if (!await isFile(join(usersRoot, "AGENTS.md"))) errors.push("缺少说明文件 AGENTS.md：users/（用户层容器）");
  }
  // "全局项目"= 有 `project.json` 的那些（与 `listGlobalProjects()` 同一口径）。
  // 只有 `projects/registry.json` 条目的目录（如 `longagentshare`）**不是**全局项目，
  // 用户侧也不该有它 —— 两处口径不一致时，回填写 5 个、检查要 6 个（实测踩到）。
  const globalIds = new Set<string>();
  for (const pid of await subdirs(projectsRoot)) {
    if (await readJsonFile(join(projectsRoot, pid, "project.json")) !== undefined) globalIds.add(pid);
  }
  for (const uid of await subdirs(usersRoot)) {
    const userDir = join(usersRoot, uid);
    const rel = `users/${uid}`;
    counter.n += 1;
    if (!await isFile(join(userDir, "user.json"))) errors.push(`用户层缺少 user.json：${rel}/`);
    if (!await isFile(join(userDir, "AGENTS.md"))) errors.push(`用户层缺少 AGENTS.md：${rel}/`);
    // P6：用户层**不提供对话能力**（不可协商）
    if (await isDir(join(userDir, "sessions"))) errors.push(`用户层不应有 sessions/（不提供对话能力）：${rel}/sessions`);
    // Task 属于 Agent × project（§3.7），用户层不设 tasks/task-types
    for (const forbidden of ["tasks", "task-types"]) {
      if (await isDir(join(userDir, forbidden))) errors.push(`用户层不应有 ${forbidden}/（Task 属于 Agent × project）：${rel}/${forbidden}`);
    }
    // 不参与装配的那几样也不该在用户层（放一份没人读的正是 architecture 2.1 的陷阱）
    for (const forbidden of ["specs", "cases", "memory"]) {
      if (await isDir(join(userDir, forbidden))) errors.push(`用户层不应有 ${forbidden}/（不参与装配 / 记忆另有位置）：${rel}/${forbidden}`);
    }
    for (const forbidden of ["flywheel.md", "concept-space.md"]) {
      if (await isFile(join(userDir, forbidden))) errors.push(`用户层不应有 ${forbidden}（不参与装配）：${rel}/`);
    }
    // 与全局项目逐项对账（§4.2.1：用户给 Agent 添加的每一个全局项目，用户侧都有一份）。
    // **含 workspace**（它本身就是全局项目，§9.1 修正版）——所以这里不需要另查顶层 workspace/。
    const userProjects = join(userDir, "projects");
    if (!await isDir(userProjects)) {
      errors.push(`用户层缺少 projects/：${rel}/`);
    } else {
      const present = new Set<string>(await subdirs(userProjects));
      for (const pid of globalIds) {
        if (!present.has(pid)) errors.push(`用户层缺少全局项目对应的目录：${rel}/projects/${pid}/`);
      }
      for (const pid of present) {
        if (!globalIds.has(pid)) errors.push(`用户层有全局项目里不存在的目录：${rel}/projects/${pid}/`);
      }
      for (const pid of present) {
        const pdir = join(userProjects, pid);
        const prel = `${rel}/projects/${pid}`;
        if (!await isFile(join(pdir, "AGENTS.md"))) errors.push(`用户 × 项目缺少 AGENTS.md：${prel}/`);
        // 用户 × 项目只有四样子结构（§9.1 修正版）：知识/日记/待办/工具。
        // 每个子目录都要有说明文件（协议 §5.2）：只查"目录在"会漏掉 AGENTS.md（2026-11-24 复核 P2-3）。
        for (const sub of ["knowledge", "daily", "todo", "tools"]) {
          const sdir = join(pdir, sub);
          if (!await isDir(sdir)) { errors.push(`用户 × 项目缺少 ${sub}/：${prel}/`); continue; }
          if (!await isFile(join(sdir, "AGENTS.md"))) errors.push(`用户 × 项目缺少说明文件 ${sub}/AGENTS.md：${prel}/`);
        }
        // 用户 × 项目也没有 sessions/tasks（与用户层同一条理由）；也**不该有**被否决的那几样
        for (const forbidden of ["sessions", "tasks", "task-types", "memory"]) {
          if (await isDir(join(pdir, forbidden))) errors.push(`用户 × 项目不应有 ${forbidden}/：${prel}/${forbidden}`);
        }
        for (const forbidden of ["flywheel.md", "concept-space.md"]) {
          if (await isFile(join(pdir, forbidden))) errors.push(`用户 × 项目不应有 ${forbidden}（不参与装配）：${prel}/`);
        }
      }
    }
  }
  // C 收窄（#141 · 0042）：interaction-harness/ 不再纳入 requireNotes——里面的活数据目录
  // （concept-space/、protocol/、cases/…）是运行数据不是结构层，要求每条数据目录写说明书不现实
  // （真机 4 处误报）。模板文件（protocol.md、skeleton/、task-types/）由上方专项检查覆盖。
  // 归 #142：活数据/模板文件的区分口径在那边设计（原 requireNotes(home, harness, …) 已删）。

  // 已提交内容里不得残留未解决的合并标记（案例 C168，判据在 `conflict-markers.ts`，与
  // `test/doc-markers.test.mjs` 同一份实现）。这里接的是**家目录仓**：那次事故的标记就是被
  // `git add -A` 提交进家目录 main 的，而结构校验是改家目录后一定会跑的那道闸。
  const markers = await scanConflictMarkers(home);
  for (const hit of markers.hits) errors.push(`冲突标记：${hit.path}:${hit.line}（${hit.text.trim().slice(0, 60)}）`);
  // 活性下限：一个文件都没读到，说明清单/遍历坏了——那时报「绿」等于没查。
  if (markers.scanned === 0) warnings.push(`冲突标记扫描没有读到任何文件（${markers.source}），门禁可能已失效`);

  // #139 · 0041 v2（architect 2026-12-15 修正判据后的实现）：
  // - **extra（只在安装副本存在）**：sync 对它们永不删除——真实风险是**静默不分发**
  //   （别的机器/Agent 读不到，且不被版本控制）→ 红，搬模板或删。
  // - **overwrite（同路径内容不同）**：分方向——模板更新（还没 sync）是正常态 → 提示先 sync；
  //   home 副本更新（有人往安装副本写）→ 红。本轮四次复犯（0036/0027/0028/0040）全是后者。
  //   「谁更新」不用 mtime（检出/存档会重置），用两条证据：① home 仓该路径有**未提交改动**（现场写入）；
  //   ② home 仓干净但 home 侧最后 commit 晚于模板侧（已提交的写入）——原案只抓①漏②（0038 式合并写入）。
  //   git 不可用/非仓 → 降级为提示（保守，不指控）。
  // - **只报模板里存在该 pid 的项目**：用户运行项目（模板无该 pid）的 specs 是活数据，报了就是误伤
  //   （首跑实测）；**本期不查 interaction-harness/**（活数据与模板文件混居，口径归下一个 Task）。
  //   templateRoot/templateProjectIds 在共享层段（D 收窄）已计算，这里直接复用。
  if (await isDir(templateRoot)) {
    const plan = await planHomeSync(templateRoot, home);
    const templateProjectIds = new Set(await subdirs(join(templateRoot, "projects")));
    const inScope = (rel: string): boolean => {
      const parts = rel.split("/");
      return parts[0] === "projects" && templateProjectIds.has(parts[1] ?? "");
    };
    counter.n += 1;
    warnings.push(`模板根：${templateRoot}（以下「只在安装副本存在/内容不同」检查的比对基准）`);
    const extra = plan.extraInHome.filter(inScope);
    for (const rel of extra) {
      errors.push(`只在安装副本存在（别的机器/Agent 读不到它，模板才是分发源）：${rel} —— 搬进仓库模板 .lifeos/${rel}，或删除`);
    }
    // overwrite 分诊的证据收集（一次性）：home 仓的脏文件集 + 两侧最后 commit 时间。
    const homeIsRepo = await isDir(join(home, ".git"));
    const dirty = homeIsRepo
      ? new Set((await gitOut(["status", "--porcelain"], home)).split("\n").map((line) => line.slice(3).trim()).filter(Boolean))
      : null;
    // 两仓「每个路径最后 commit 时间」一次拿全（家目录仓很大，逐文件 git log -1 是 O(n) 子进程，
    // 真机首跑 2m37s 的教训）——输出按时间倒序，每个路径第一次出现即最新。
    const commitMap = async (repo: string): Promise<Map<string, string>> => {
      const out = await gitOut(["log", "--format=%cI", "--name-only", "--", "projects"], repo);
      const map = new Map<string, string>();
      let at: string | undefined;
      for (const line of out.split("\n")) {
        if (/^\d{4}-\d{2}-\d{2}T/.test(line)) { at = line; continue; }
        const rel = line.trim();
        if (at !== undefined && rel !== "" && !map.has(rel)) map.set(rel, at);
      }
      return map;
    };
    const [homeCommits, templateCommits] = await Promise.all([commitMap(home), commitMap(templateRoot)]);
    for (const entry of plan.entries) {
      if (entry.action !== "overwrite" || !inScope(entry.path)) continue;
      const rel = entry.path;
      if (dirty !== null && dirty.has(rel)) {
        errors.push(`这份内容比模板新（home 仓有未提交改动）——看起来是写进了安装副本：${rel} —— 搬进仓库模板 .lifeos/${rel}，否则下次 home:sync --apply 会覆盖掉它`);
        continue;
      }
      const homeAt = homeCommits.get(rel);
      const templateAt = templateCommits.get(rel);
      if (homeAt !== undefined && templateAt !== undefined && homeAt > templateAt) {
        errors.push(`这份内容比模板新（home 仓最后提交晚于模板）——疑似写进了安装副本：${rel} —— 搬进仓库模板 .lifeos/${rel}，否则下次 home:sync --apply 会覆盖掉它`);
      } else {
        warnings.push(`${rel} 与模板内容不同（多为模板已更新还没同步）——先跑 pnpm home:sync --apply 对齐`);
      }
    }
  } else {
    warnings.push(`模板根不存在（${templateRoot}）——「只在安装副本存在/内容不同」门禁未生效`);
  }

  return { errors, warnings, checked: counter.n };
}
