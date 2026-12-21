// 项目（= 被某个 Agent 打开的目录）的私有绑定层（.lifeos/projects/lifeos/knowledge/architecture/agent.md §5.6）。
//
// 形态（2026-10-22 校正）：
// - 项目是**全局实体**：`~/.lifeos/projects/<projectId>/project.json` 是共享身份；共享记忆与 specs 也在这里。
// - 本文件只负责该 Agent 的**私有绑定**：`agents/<id>/projects/<pid>/`（只有会话、任务与 Agent × 项目的规范，协议 §5.3）；
//   目录在就是绑定（"结构即事实"）。
// - pid = 可读目录名（中文允许）；同 path 幂等复用；旧 uuid 目录读取时懒迁移。
// - manifest 只落家目录，**不写进用户项目目录**（保持用户仓库干净）。
// - 共享 workspace 是顶层特殊项目 `projects/workspace/`；Agent 私有同名 `agents/<id>/projects/workspace/`。
import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { resolveHome } from "./home.ts";
import { sanitizeSegment } from "./segments.ts";
import { ensureGlobalProject, listGlobalProjects, ownerOf, readGlobalProject, type GlobalProject } from "./project-registry.ts";
import { ensureOwnerUser } from "./identity.ts";
import { ensureAgentProjectLayer } from "./project-skeleton.ts";
import { ensureDefaultTask, listTasks, type TaskSummary } from "./tasks.ts";
import { agentKindOf, readAgent, writeAgent } from "./agents.ts";
import { broadcast } from "./events.ts";

// id = 目录名 = **可读名**（用户会直接翻文件系统，2026-10-19 定）：中文允许；
// 旧设计的 uuid 目录在读取时懒迁移成可读名（manifest 里留 legacyId 供旧 URL 反查）。
export type ProjectManifest = { schemaVersion: 1; id: string; name: string; path: string; legacyId?: string };

export { sanitizeSegment } from "./segments.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 在某个 Agent 的 projects/ 下取一个不冲突的目录名（同名就 -2/-3）。 */
export async function uniqueSegment(agentId: string, base: string): Promise<string> {
  const taken = new Set(await readdir(agentProjectsRoot(agentId)).catch(() => [] as string[]));
  let candidate = base;
  for (let n = 2; taken.has(candidate); n += 1) candidate = `${base.slice(0, 55)}-${n}`;
  return candidate;
}
export type ProjectError = { code: string; message: string; status: 400 | 404 | 422 };

const agentProjectsRoot = (agentId: string) => join(resolveHome(), "agents", agentId, "projects");

/** uuidv7：48 位时间戳 + version 7 + variant 10（与 Pi 的 createSessionId 同构）。 */
export function uuidv7(): string {
  const now = Date.now();
  const bytes = randomBytes(16);
  const ts = (shift: number) => Math.floor(now / 2 ** shift) % 256;
  bytes[0] = ts(40); bytes[1] = ts(32); bytes[2] = ts(24); bytes[3] = ts(16); bytes[4] = ts(8); bytes[5] = ts(0);
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);   // version 7
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);   // variant 10
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const parseManifest = (raw: string): ProjectManifest | undefined => {
  try {
    const parsed = JSON.parse(raw) as Partial<ProjectManifest>;
    return typeof parsed.id === "string" && typeof parsed.path === "string" && typeof parsed.name === "string"
      ? {
          schemaVersion: 1, id: parsed.id, name: parsed.name, path: parsed.path,
          ...(typeof parsed.legacyId === "string" ? { legacyId: parsed.legacyId } : {}),   // 旧 pid 反查要用
        }
      : undefined;
  } catch { return undefined; }
};

/** 读一个绑定的项目身份：来自共享层 `projects/<pid>/project.json`（协议 §5.3）；外部项目才有 path。 */
export async function readProjectManifest(agentId: string, pid: string): Promise<ProjectManifest | undefined> {
  if (pid === "workspace") return undefined;
  if (!(await stat(join(agentProjectsRoot(agentId), pid)).then((info) => info.isDirectory(), () => false))) return undefined;
  const global = await readGlobalProject(pid);
  if (global === undefined || global.path === undefined) return undefined;
  return { schemaVersion: 1, id: global.id, name: global.name, path: global.path };
}

/** 该 Agent 名下所有带 manifest 的项目（外部项目）；列表与"同 path 幂等"都用它。 */
export async function readProjectManifests(agentId: string): Promise<Map<string, ProjectManifest>> {
  const out = new Map<string, ProjectManifest>();
  for (const dir of await scanProjectDirs(agentId)) {
    if (UUID_RE.test(dir)) continue;   // 旧 uuid 绑定目录不再自动迁移（历史数据搬迁另议）
    const manifest = await readProjectManifest(agentId, dir);
    if (manifest !== undefined) {
      await ensureAgentProjectLayer(join(agentProjectsRoot(agentId), dir));
      const global = await ensureGlobalProject(manifest.path, manifest.id, requesterOwner());
      out.set(global.id === manifest.id ? manifest.id : dir, global.id === manifest.id ? manifest : { ...manifest, id: dir });
    }
  }
  return out;
}

/**
 * 注册 = "打开一个目录"（同 path 幂等复用；否则 uuidv7 新建）。
 * 返回 404/400 错误语义交由调用方转 HTTP。
 */
/** 项目在界面上的投影：id/name 都有；外部项目才带 path（workspace 的家目录不暴露）。 */
export type ProjectItem = {
  id: string;
  name: string;
  isDefault: boolean;
  path?: string;
  /** 视觉标识（任务 0005）：一个 emoji 或内置图标名；没有该键 = 没有图标（不编占位）。 */
  icon?: string;
};

/** 扫描某 Agent 的项目目录（只看目录，文件忽略；排序稳定）。 */
export async function scanProjectDirs(agentId: string): Promise<string[]> {
  const entries = await readdir(agentProjectsRoot(agentId), { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort();
}

/** 列表 = projects/ 下的目录 − 已移除项；默认项目置顶，其余按名字。 */
export async function listAgentProjects(agentId: string): Promise<ProjectItem[]> {
  const agent = await readAgent(agentId);
  if (agent === undefined) return [];
  /*
   * 人的项目 = **它拥有的**（Task 0010 · docs/06 派生规则 2）。
   *
   * 为什么不能扫 `users/<uid>/projects/`：那是**物化**（会话/任务落在哪儿），删掉目录不代表
   * 项目不再是他的。判据是 `project.json.owner`——所以"删掉物化目录后列表仍在"是本条的活性用例。
   * （对 ai agent 不这样算：它的参与物化已经等于它该看到的，另起一份来源就是第二份真相。）
   */
  if (agentKindOf(agent) === "human") return await listHumanOwnedProjects(agent);
  // `hiddenProjectIds` 只对 ai 生效（docs/07 §3）：人拥有全部项目，隐藏清单对它没有意义（上面已提前返回）。
  const defaultId = agent.defaultProjectId ?? "workspace";
  const manifests = await readProjectManifests(agentId);
  const hidden = new Set(agent.hiddenProjectIds ?? []);
  const items: ProjectItem[] = [];
  for (const dir of await scanProjectDirs(agentId)) {
    if (hidden.has(dir)) continue;
    const manifest = manifests.get(dir);
    // 任务 0005：项目名以 `project.json` 的 `name` 为准，`basename(path)` 只兜底。
    // 旧写法只用 basename → worktree 绑定后项目名显示成 "worktree"（实测，01 §3 第 8 条）。
    const global = dir === "workspace" ? undefined : await readGlobalProject(dir).catch(() => undefined);
    const name = dir === "workspace"
      ? "workspace"
      : global !== undefined && global.name.trim() !== ""
        ? global.name.trim()
        : manifest !== undefined
          ? basename(manifest.path) || dir
          : dir;
    const icon = global?.icon;
    const path = dir === "workspace" ? undefined : manifest?.path ?? join(agentProjectsRoot(agentId), dir);
    items.push({ id: dir, name, isDefault: dir === defaultId, ...(path !== undefined ? { path } : {}), ...(icon !== undefined ? { icon } : {}) });
  }
  items.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
  return items;
}

/**
 * human 拥有的项目（Task 0010）：全部全局项目里 `owner` 指向本机主人的那些，外加 workspace。
 * 排序与 ai 分支同口径（默认项目在前，再按名字）。
 */
async function listHumanOwnedProjects(agent: Awaited<ReturnType<typeof readAgent>>): Promise<ProjectItem[]> {
  if (agent === undefined) return [];
  const ownerId = ensureOwnerUser().id;
  const defaultId = agent.defaultProjectId ?? "workspace";
  const items: ProjectItem[] = [
    { id: "workspace", name: "workspace", isDefault: defaultId === "workspace" },
  ];
  for (const project of (await listGlobalProjects()).values()) {
    if (project.id === "workspace") continue;
    const owner = ownerOf(project);
    if (!(owner.kind === "user" && owner.id === ownerId)) continue;
    items.push({
      id: project.id,
      name: project.name.trim() !== "" ? project.name.trim() : project.id,
      isDefault: project.id === defaultId,
      ...(project.path !== undefined ? { path: project.path } : {}),
      ...(project.icon !== undefined ? { icon: project.icon } : {}),
    });
  }
  items.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
  return items;
}

/* ──────────────────── 项目 → 运行目标 / cwd（唯一实现） ──────────────────── */

/**
 * 项目在运行时的投影：`id` / 显示名 / **cwd**。
 *
 * 三个建会话入口（HTTP `POST …/sessions`、房间 `@X`、`ask`/`send`）都必须走这里
 * —— 上一版它们各算一套，实测出现"同一个项目、三条路径三个 cwd"（reviewer 0005 · P7-c 的 P1-N1）。
 */
export type ProjectTarget = { id: string; name: string; path?: string };

/**
 * 这个 Agent 的某个 project → 运行目标（`path` 是 cwd；`workspace` 为 `undefined`，家目录不在这里暴露）。
 *
 * 判定顺序（与 `src/server.ts` 原来的 `resolveProject` **逐字一致**，本次只是搬到本文件成唯一实现）：
 * 1. `workspace`：内置项目，cwd 由调用方取 `resolveHome()`；
 * 2. 该 Agent 有 manifest（= 绑定目录在 **且** 共享层 `project.json` 有 `path`）→ 用它；
 * 3. 旧 URL（`?project=<uuid>`）兼容：按 `legacyId`/`id` 反查；
 * 4. 绑定目录存在（"结构即事实"，内部项目）→ cwd = 该目录。
 */
export async function resolveProjectTarget(agentId: string, pid: string): Promise<ProjectTarget | undefined> {
  if (pid === "workspace") return { id: "workspace", name: "workspace" };
  const manifest = await readProjectManifest(agentId, pid);
  if (manifest !== undefined) return { id: manifest.id, name: basename(manifest.path) || manifest.name, path: manifest.path };
  for (const entry of (await readProjectManifests(agentId)).values()) {
    if (entry.id === pid || entry.legacyId === pid) return { id: entry.id, name: basename(entry.path) || entry.name, path: entry.path };
  }
  const info = await stat(join(agentProjectsRoot(agentId), pid)).catch(() => undefined);
  if (info?.isDirectory() === true) return { id: pid, name: pid, path: join(agentProjectsRoot(agentId), pid) };
  return undefined;
}

/** 建会话时取 cwd 的失败族（每条都要能说清"下一步做什么"）。 */
export type ProjectCwdError = { ok: false; code: "project_not_found" | "project_path_missing"; message: string };

/**
 * 在某 project 下**建一条会话**时，工具应该在哪个目录跑（唯一实现）。
 *
 * ## 为什么不直接用 `resolveProjectTarget().path`
 *
 * `resolveProjectTarget` 回答的是"这个 project 能不能用、叫什么"（列表/概览/任务端点用）；
 * 而 cwd 回答的是"**工具会在这里读写用户的文件**"。后者对"猜错"的容忍度低得多，
 * 所以要严格一档：身份残缺时**报错，不猜**。
 *
 * ## 四条分支（每条都写清"为什么"）
 *
 * | 情形 | cwd | 为什么 |
 * |---|---|---|
 * | `workspace` | 家目录 | 内置项目的定义 |
 * | 有 manifest（绑定目录在 + 共享层有 `path`） | `path` | 正常路径 |
 * | **没有全局身份**、绑定目录在（内部项目） | 该绑定目录 | 「结构即事实」，2026-10-18 起就是这条（`test/api.test.mjs` 的 demo-project 用例依赖它） |
 * | **有全局身份但没有 `path`**（或绑定目录不在） | **报错** | 身份残缺。猜成绑定目录 = 让 Agent 把用户文件写进 `agents/<id>/projects/<pid>/`（那里放的是会话与 Task）；猜成家目录 = 让它写进 `.lifeos` 根。两种都是"静默在错目录里读写" |
 *
 * 上一版（P7-c 第一版）这个函数在 `server.ts` 里以闭包形式存在，且第 4 种情形直接 `return resolveHome()`。
 * 实测（`evidence/p7c/complaint-p1n1.mjs`）：共享层 `project.json` 丢 `path` 时，
 * `ensurePeerProject` 说"已经绑了"、这个函数说"查不到"，两条判据分叉 → 新会话 cwd = 家目录，
 * **无 warn、无日志、接口照样 202**。
 */
export async function cwdOfProject(agentId: string, pid: string): Promise<{ ok: true; cwd: string } | ProjectCwdError> {
  if (pid === "workspace") return { ok: true, cwd: resolveHome() };
  const manifest = await readProjectManifest(agentId, pid);
  if (manifest !== undefined) return { ok: true, cwd: manifest.path };

  /*
   * 到这里 manifest 不可用。**必须分成两种**，不能混成一个"没绑上"：
   * - 全局身份在 → 身份残缺（缺 path，或绑定目录不在），不猜；
   * - 全局身份不在 → 内部项目，cwd = 绑定目录（沿用既有语义）。
   */
  const global = await readGlobalProject(pid).catch(() => undefined);
  if (global !== undefined) {
    /*
     * Task 0010（docs/06 派生规则 2）：**owner 是人的项目不需要绑定目录**——
     * 它没有 `agents/<id>/projects/<pid>/project.json`，cwd 直接取全局项目的 path。
     * 判据是 owner（不是"目录在不在"）：人拥有全部项目，不该为每个项目各绑一次。
     */
    const owner = ownerOf(global);
    const caller = await readAgent(agentId).catch(() => undefined);
    const callerIsHuman = caller !== undefined && agentKindOf(caller) === "human";
    if (callerIsHuman && owner.kind === "user" && owner.id === ensureOwnerUser().id) {
      if (global.path !== undefined) return { ok: true, cwd: global.path };
      return { ok: true, cwd: resolveHome() };     // 无 path 的全局项目（workspace 类）= 家目录
    }
    const info = await stat(join(agentProjectsRoot(agentId), pid)).then((item) => item.isDirectory(), () => false);
    return {
      ok: false,
      code: "project_path_missing",
      message: info
        ? `项目 "${pid}" 的身份不完整：共享层 projects/${pid}/project.json 没有 path，无法确定工具应该在哪个目录跑。修好它的 path（或用 POST /api/agents/:id/projects 重新打开该目录）后再建会话。`
        : `Agent "${agentId}" 没有绑定项目 "${pid}"：先绑定（房间 @ / 发消息前会自动绑定），再建会话。`,
    };
  }
  const target = await resolveProjectTarget(agentId, pid);
  if (target?.path !== undefined) return { ok: true, cwd: target.path };
  return { ok: false, code: "project_not_found", message: `找不到项目 "${pid}"（Agent "${agentId}" 下既没有绑定目录，也没有同名全局项目）` };
}

/**
 * 当前创建入口的**归属**（Task 0010 · docs/08）：Life Agent 代用户建项目 → 归属是用户。
 * 这是"请求者"的唯一判定点：以后 Agent 自建时，从调用方传入 `{kind:"agent", id}` 即可，不改注册路径。
 */
function requesterOwner(): { kind: "user" | "agent"; id: string } {
  return { kind: "user", id: ensureOwnerUser().id };
}

/** 项目概览（Task 0010）：分组头计数药丸点开的概览卡数据。 */
export type ProjectOverview = {
  /** 项目外部路径；默认项目（workspace）无 path → null。path 本就在 /projects 列表返回，无新增暴露。 */
  path: string | null;
  isDefault: boolean;
  /** 该 Agent × 项目下的 Task（协议 §3.7：Task 归属 Agent×Project）；与 /tasks 同一实现（api 2.7）。 */
  tasks: { total: number; running: number };
  /** 协议资产计数（02-design §4）：共享项目层各目录的数量；目录缺失 = 0（可选目录，不是异常）。 */
  assets: { knowledge: number; cases: number; tools: number; specs: number };
};

/**
 * 共享项目层的资产计数。
 *
 * 口径（02-design §4）：knowledge = 递归 .md（排除 AGENTS.md 说明文件）；cases = 顶层 .md；
 * tools / specs = 顶层子目录（协议：一个工具/主题一个目录）。目录缺失 = 0 —— 这些目录是
 * "用到才建"的（协议 §10），没有不是错误。
 */
async function countSharedAssets(pid: string): Promise<ProjectOverview["assets"]> {
  const base = join(resolveHome(), "projects", pid);
  const md = (entry: Dirent) => entry.isFile() && entry.name.endsWith(".md") && entry.name !== "AGENTS.md";
  const [knowledge, cases, tools, specs] = await Promise.all([
    readdir(join(base, "knowledge"), { recursive: true, withFileTypes: true }).catch(() => [] as Dirent[])
      .then((entries) => entries.filter(md).length),
    readdir(join(base, "cases"), { withFileTypes: true }).catch(() => [] as Dirent[])
      .then((entries) => entries.filter(md).length),
    readdir(join(base, "tools"), { withFileTypes: true }).catch(() => [] as Dirent[])
      .then((entries) => entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).length),
    readdir(join(base, "specs"), { withFileTypes: true }).catch(() => [] as Dirent[])
      .then((entries) => entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).length),
  ]);
  return { knowledge, cases, tools, specs };
}

/**
 * 组装项目概览（Task 0010）。
 *
 * 为什么不含 sessions：对话数在分组头行上已有（groups 数据），后端重算会出现"行与卡不一致"
 * 的两个来源（api 2.10）——卡上的对话数直接用行同一份。
 * tasks 与 GET /tasks 调同一个 `listTasks`（api 2.7：一个事实一处实现）。
 */
export async function projectOverview(
  agentId: string,
  project: { id: string; path?: string },
  isDefault: boolean,
): Promise<ProjectOverview> {
  const [tasks, assets] = await Promise.all([
    listTasks({ agentId, projectId: project.id }).then((items) => ({
      total: items.length,
      running: items.filter((task) => task.status === "进行中").length,
    })),
    countSharedAssets(project.id),
  ]);
  return { path: project.path ?? null, isDefault, tasks, assets };
}

/** 注册并绑定：同 path 幂等复用；之前"从列表移除"过的话摘掉 hidden 标记（重新出现）。 */
export async function bindProject(agentId: string, path: string): Promise<{ project: ProjectItem; created: boolean; changed: boolean; defaultTask: TaskSummary } | ProjectError> {
  const agent = await readAgent(agentId);
  if (agent === undefined) return { code: "agent_not_found", message: "找不到这个 Agent", status: 404 };
  const registered = await registerProject(agentId, path).catch((error: unknown) => {
    // 项目骨架或默认 Task 建不出来：返回可读错误，且（新建绑定时）已回滚到"没添加过"的状态
    if (error instanceof DefaultTaskFailed) return { code: "default_task_failed" as const, message: error.message, status: 422 as const };
    throw error;
  });
  if ("code" in registered) return registered;
  const defaultId = agent.defaultProjectId ?? "workspace";
  const project: ProjectItem = {
    id: registered.project.id, name: registered.project.name, path: registered.project.path,
    isDefault: registered.project.id === defaultId,
  };
  const hidden = (agent.hiddenProjectIds ?? []).filter((item) => item !== project.id);
  const unhidden = hidden.length !== (agent.hiddenProjectIds ?? []).length;
  if (unhidden) await writeAgent({ ...agent, hiddenProjectIds: hidden });
  const changed = registered.created || unhidden;
  // 写操作在共享实现里广播：工具与 HTTP 两条入口都会闭环，不依赖调用方记得 notify
  if (changed) broadcast({ type: "agents_changed" });
  return { project, created: registered.created, changed, defaultTask: registered.defaultTask };
}

/** 从该 Agent 的列表移除：写 hiddenProjectIds；目录、manifest、会话全部保留；默认项目不可移除。 */
export async function unbindProject(agentId: string, pid: string): Promise<"unbound" | ProjectError> {
  const agent = await readAgent(agentId);
  if (agent === undefined) return { code: "agent_not_found", message: "找不到这个 Agent", status: 404 };
  const defaultId = agent.defaultProjectId ?? "workspace";
  if (pid === "workspace" || pid === defaultId) return { code: "cannot_unbind_default", message: "默认项目不可解绑", status: 400 };
  const hidden = agent.hiddenProjectIds ?? [];
  if (hidden.includes(pid)) return { code: "project_not_found", message: "该 Agent 下没有这个项目", status: 404 };
  if (!(await scanProjectDirs(agentId)).includes(pid)) return { code: "project_not_found", message: "该 Agent 下没有这个项目", status: 404 };
  await writeAgent({ ...agent, hiddenProjectIds: [...hidden, pid] });
  broadcast({ type: "agents_changed" });
  return "unbound";
}

export async function registerProject(agentId: string, path: string): Promise<{ project: ProjectManifest; created: boolean; defaultTask: TaskSummary } | ProjectError> {
  const target = resolve(path.trim());
  const info = await stat(target).catch(() => undefined);
  if (info === undefined) return { code: "not_found", message: "目录不存在", status: 404 };
  if (!info.isDirectory()) return { code: "not_a_directory", message: "不是目录", status: 400 };
  const existing = await readProjectManifests(agentId);
  for (const project of existing.values()) {
    if (project.path === target) {
      // 已有绑定：确保全局注册表有同 path 的条目，并让 Agent 的绑定目录名 = 全局 id
      const global = await ensureGlobalProject(project.path, project.id, requesterOwner());
      const bound = await bindAgentProject(agentId, project.id, global);
      return { project: bound.manifest, created: false, defaultTask: bound.defaultTask };
    }
  }
  const name = basename(target) || target;
  // 注意：这里**不传 executorAgentId**——绑定本身即参与物化（bindAgentProject 建目录并保证回滚）；
  // 若注册时先物化，ensureDefaultTask 失败的回滚会把它当成"本来就在"，留下半绑定目录（project-bind 422 用例抓到的）。
  const global = await ensureGlobalProject(target, sanitizeSegment(name), requesterOwner());   // 目录名 = 项目名（可读）
  const bound = await bindAgentProject(agentId, undefined, global);
  return { project: bound.manifest, created: true, defaultTask: bound.defaultTask };
}

/**
 * 把全局项目绑定到 Agent：目录名 = 全局 id（会话/记录/私有记忆都在这个目录下）。
 * 旧绑定目录名不同时顺便改名（会话文件跟着搬）。
 */
async function bindAgentProject(agentId: string, localId: string | undefined, global: GlobalProject): Promise<{ manifest: ProjectManifest; defaultTask: TaskSummary }> {
  const targetDir = join(agentProjectsRoot(agentId), global.id);
  const sourceDir = localId !== undefined && localId !== global.id ? join(agentProjectsRoot(agentId), localId) : targetDir;
  const existedBefore = await stat(targetDir).then((info) => info.isDirectory(), () => false);
  const moved = sourceDir !== targetDir;
  if (moved) {
    const targetExists = await stat(targetDir).catch(() => undefined);
    if (targetExists === undefined) await rename(sourceDir, targetDir).catch(() => { /* 并发/已搬走：按现状 */ });
  }
  if (global.path === undefined) throw new Error(`external project ${global.id} has no path`);
  // Agent × 项目层骨架（create-only，协议 §5.1）；身份只在共享层 project.json（协议 §5.3）
  await ensureAgentProjectLayer(targetDir);
  // 默认 Task：每个 Agent × 项目一个（协议 §6.1）。它是绑定的硬前提：
  // 失败就说明这个项目不能正常用（新建会话会立刻失败），所以不能留下"项目在列表里但用不了"的半成品。
  let defaultTask: TaskSummary;
  try {
    defaultTask = await ensureDefaultTask({ agentId, projectId: global.id });
  } catch (error) {
    // 只回滚**本次新建**的绑定目录；搬过来的目录里有会话文件，删掉就是丢数据，绝不动。
    if (!existedBefore && !moved) await rm(targetDir, { recursive: true, force: true }).catch(() => {});
    throw new DefaultTaskFailed(global.id, error instanceof Error ? error.message : String(error));
  }
  return { manifest: { schemaVersion: 1, id: global.id, name: global.name, path: global.path }, defaultTask };
}

/** 默认 Task 建不出来：带上原因，让 HTTP / 工具层能给可读错误，而不是 500 纯文本。 */
export class DefaultTaskFailed extends Error {
  readonly projectId: string;
  constructor(projectId: string, reason: string) {
    super(`默认 Task 创建失败：${reason}`);
    this.name = "DefaultTaskFailed";
    this.projectId = projectId;
  }
}

/**
 * 跨 Agent 派活的**项目校验**（Task 0012 · C525）——判据唯一实现，两个工具都调它。
 *
 * 为什么需要：`projectId` 省略时旧代码取**调用方当前项目**，但那个 id 不代表对方参与了它。
 * 实测后果：派活把 Task 建进对方没参与的项目，云起左栏于是出现一个它不该有的 `lifeos` 组。
 *
 * 规则（与用户 2026-12-21 拍板一致）：
 * - **同 Agent**（`target === caller`）：不校验，保持现状（自派活不受影响）；
 * - **跨 Agent 且 projectId 为空** → `project_required`：「缺省 = 你当前项目」不是对方的事实；
 * - **跨 Agent 且对方未参与** → `agent_not_in_project`，错误里**列出它实际参与的项目**，
 *   让派活方一眼知道该传什么（不给"猜一个"的机会）。
 */
export async function dispatchTargetVerdict(
  callerAgentId: string,
  targetAgentId: string,
  projectId: string | undefined,
): Promise<{ ok: true; projectId: string } | { ok: false; code: "project_required" | "agent_not_in_project"; message: string }> {
  const wanted = (projectId ?? "").trim();
  if (targetAgentId === callerAgentId) return { ok: true, projectId: wanted === "" ? "workspace" : wanted };
  if (wanted === "") {
    return {
      ok: false,
      code: "project_required",
      message: `跨 Agent 派活必须显式给 projectId：默认值是你的当前项目（${callerAgentId} 的），不代表 ${targetAgentId} 参与了它。`
        + `先用 lifeos_project_list（agent=${targetAgentId}）看它参与的项目。`,
    };
  }
  const theirs = await listAgentProjects(targetAgentId).catch(() => []);
  const ids = theirs.map((item) => item.id);
  if (!ids.includes(wanted)) {
    return {
      ok: false,
      code: "agent_not_in_project",
      message: `Agent "${targetAgentId}" 没有参与项目 "${wanted}"。它实际参与：${ids.length > 0 ? ids.join(", ") : "（没有任何项目）"}。`,
    };
  }
  return { ok: true, projectId: wanted };
}
