// 全局项目注册表（协议 §4.2、§5.3）：`~/.lifeos/projects/<id>/project.json` 是项目身份的唯一来源；骨架由 project-skeleton 补齐。
// 项目是全局实体：同一个目录无论被多少个 Agent 打开，都只有一个全局 id。
// 记忆的「项目共享记忆」、项目 specs 与跨项目读取都用这个 id；workspace 是特殊全局项目（无 path）。
import { createHash } from "node:crypto";
import { readFile, readdir, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { resolveHome } from "./home.ts";
import { log } from "./logging.ts";
import { existingUserId, userProjectDirOf } from "./profile.ts";
import { ensureOwnerUser } from "./identity.ts";
import { entityId, sanitizeSegment, uniqueId } from "./segments.ts";
import { ensureAgentProjectLayer, ensureSharedLayer, ensureUserProjectLayer } from "./project-skeleton.ts";

/**
 * 项目归属（Task 0010 · `docs/06-归属规则补充.md`）：**1:1 属性**，落在 `project.json.owner`。
 * - `user`：本机主人（当前所有项目都是这一档）；
 * - `agent`：Agent 自建（将来才有创建入口）；创建者自动成为参与者（物化由注册路径做）。
 */
export type ProjectOwner = { kind: "user" | "agent"; id: string };

export type GlobalProject = { schemaVersion: 1; id: string; name: string; path?: string; icon?: string; owner?: ProjectOwner };

/** `icon` 的形态（任务 0005 · 用户 2026-11-03 拍板）：
 *  **一个 emoji 或一个内置图标名**，不是图片文件。
 *  为什么不做图片：存储/尺寸/裁剪/缓存/迁移是另一个量级；6 个参考项目里
 *  有视觉标识的 3 个（Open WebUI / Zulip / Rocket.Chat）全部是单字符形态。
 *  空串、非字符串、超过 32 字符一律视为“没有图标”（不编占位）。 */
export const ICON_MAX_CHARS = 32;

export function normalizeIcon(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "") return undefined;
  if ([...trimmed].length > ICON_MAX_CHARS) return undefined;
  if (/[\r\n\t]/.test(trimmed)) return undefined;
  return trimmed;
}

const registryRoot = () => join(resolveHome(), "projects");

/**
 * 路径 → 稳定但不透明的 id（`project-a1b2c3`）。
 *
 * 为什么不用随机：同一个目录必须永远得到同一个 id（幂等注册是硬要求）。
 * 为什么不用 sanitizeSegment：中文 id 会进 URL，必坏。
 * hash 取路径的 sha1 前 6 位——极低碰撞，且同路径确定。
 */
function opaqueProjectId(canonicalPath: string): string {
  const digest = createHash("sha1").update(canonicalPath).digest("hex").slice(0, 6);
  return `project-${digest}`;
}
const manifestPath = (id: string) => join(registryRoot(), id, "project.json");

/** owner 形状解析（坏值 → undefined，走缺省规则；不静默编一个 id）。 */
export function parseProjectOwner(value: unknown): ProjectOwner | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as { kind?: unknown; id?: unknown };
  if (record.kind !== "user" && record.kind !== "agent") return undefined;
  if (typeof record.id !== "string" || record.id.trim() === "") return undefined;
  return { kind: record.kind, id: record.id.trim() };
}

/**
 * 缺省规则 —— **唯一实现**（Task 0010）：没有 `owner` 的老项目属于本机主人。
 * 为什么只做一处：调用方各补一遍 = 第二份判定，哪天真要改缺省（如 Agent 自建）就会漏。
 */
export function ownerOf(project: Pick<GlobalProject, "owner">): ProjectOwner {
  return project.owner ?? { kind: "user", id: ensureOwnerUser().id };
}

/** 新建项目时的 owner：当前 = 本机主人（Agent 自建入口本单不做）。 */
export function defaultProjectOwner(): ProjectOwner {
  return { kind: "user", id: ensureOwnerUser().id };
}

const parse = (raw: string): GlobalProject | undefined => {
  try {
    const parsed = JSON.parse(raw) as Partial<GlobalProject>;
    if (typeof parsed.id !== "string" || typeof parsed.name !== "string") return undefined;
    const icon = normalizeIcon(parsed.icon);
    const owner = parseProjectOwner(parsed.owner);
    return {
      schemaVersion: 1, id: parsed.id, name: parsed.name,
      ...(typeof parsed.path === "string" && parsed.path !== "" ? { path: parsed.path } : {}),
      ...(icon !== undefined ? { icon } : {}),
      ...(owner !== undefined ? { owner } : {}),
    };
  } catch { return undefined; }
};

/** 共享 workspace：所有 Agent 的全局特殊项目；id 与私有 workspace 同名，靠层级区分。 */
export const SHARED_WORKSPACE_ID = "workspace";

export async function ensureSharedWorkspace(): Promise<GlobalProject> {
  const project: GlobalProject = { schemaVersion: 1, id: SHARED_WORKSPACE_ID, name: "workspace", owner: defaultProjectOwner() };
  await ensureSharedLayer(join(registryRoot(), SHARED_WORKSPACE_ID), project);
  return project;
}

/** 全局项目 id 清单（目录名 = id；忽略隐藏目录与坏文件）。 */
export async function listGlobalProjects(): Promise<Map<string, GlobalProject>> {
  const out = new Map<string, GlobalProject>();
  const workspace = await ensureSharedWorkspace();
  out.set(workspace.id, workspace);
  const entries = await readdir(registryRoot(), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const project = await readGlobalProject(entry.name);
    if (project !== undefined) {
      await ensureSharedLayer(join(registryRoot(), project.id), project);
      out.set(project.id, project);
    }
  }
  return out;
}

export async function readGlobalProject(id: string): Promise<GlobalProject | undefined> {
  // 没有 project.json（ENOENT）是正常分支——不是所有 projects/<pid>/ 都是全局项目；
  // 其他读失败（权限/IO）按 backend 2.9 留 debug 痕，不当"没有"。
  const raw = await readFile(manifestPath(id), "utf8").catch((err: unknown) => {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      void log.debug("project-registry", "readGlobalProject", "读 project.json 失败，该项目不计", {
        details: { pid: id, message: err instanceof Error ? err.message : String(err) },
      });
    }
    return "";
  });
  return parse(raw);
}

/** 规范化路径（解析符号链接）；不存在时退回 resolve。 */
async function canonical(path: string): Promise<string> {
  return realpath(path).catch(() => resolve(path));
}

/**
 * 注册一个目录为全局项目（同 path 幂等）。
 * - 同一个 path 永远返回同一个 id；
 * - 不同 path 同名 → `<name>-2`、`<name>-3`；
 * - `preferredName` 用来让已有 Agent 的目录名尽量保持不变。
 */
/**
 * 注册一个目录为全局项目（Task 0010 · docs/08）：**owner 必须由调用方显式给出**。
 *
 * 归属 = **请求者**，不是执行者：用户让 Life Agent 建 → `{kind:"user", id:用户}`；
 * 将来 Agent 自建 → `{kind:"agent", id:该 Agent}`。同一段代码、参数不同——
 * **不许在这里"从全局推断本机主人"**（那是第二份判据；缺省只在老数据没有 owner 时由 `ownerOf` 兜底）。
 *
 * `executorAgentId`（可选）= 实际执行注册的 Agent：代建时它也要参与物化
 * （否则它进不去自己刚建的项目）。
 */
export async function registerGlobalProject(
  path: string,
  preferredName: string | undefined,
  owner: ProjectOwner,
  executorAgentId?: string,
): Promise<GlobalProject> {
  const target = resolve(path);                       // 存用户看到的路径（不把 /tmp 变成 /private/tmp）
  const canonicalTarget = await canonical(target);    // 匹配用 canonical（符号链接也视为同一目录）
  // 特殊：注册 home 等于共享 workspace；返回同一个 workspace 身份。
  if (canonicalTarget === await canonical(resolveHome())) return await ensureSharedWorkspace();
  const projects = [...(await listGlobalProjects()).values()];
  for (const project of projects) {
    if (project.path !== undefined && await canonical(project.path) === canonicalTarget) return project;
  }
  // id 必须 ASCII：pid 会进 URL（`/api/agents/:id/projects/:pid/...`），而前端不做 encodeURIComponent。
  // 以前用 sanitizeSegment（允许中文），只要有人注册中文目录就会产出中文 pid → 请求直接坏掉。
  // 现在：名字可读的走 ASCII slug；转不出就用不透明但**稳定**的 `project-<hash>`（不是随机，
  // 同一路径永远同一个 id），并在 name 里保留可读名——界面显示 name，id 只内部用（07-id-normalization.md）。
  const displayName = basename(target) || (preferredName ?? "");
  const wanted = preferredName !== undefined && preferredName !== "" ? preferredName : displayName;
  const generated = entityId(wanted, "url");
  const base = generated.ok ? generated.id : opaqueProjectId(canonicalTarget);
  const taken = new Set((await readdir(registryRoot()).catch(() => [] as string[])).filter((name) => !name.startsWith(".")));
  const id = uniqueId(base, taken);
  const project: GlobalProject = { schemaVersion: 1, id, name: displayName || id, path: target, owner };
  await ensureSharedLayer(join(registryRoot(), id), project);
  /*
   * docs/06 派生规则 2：**创建者自动成为参与者** —— owner 是 Agent 时立刻物化它的项目层
   * （位于 agents 目录下的该 Agent 项目目录），不用再"邀请自己"。
   *
   * 当前所有创建入口的 owner 都是 user（人建项目），所以这条今天不会触发；
   * 放在注册路径里，是为了"将来 Agent 自建项目"时不需要再改第二处（一条 UT 占住行为）。
   */
  const participants = new Set<string>();
  if (owner.kind === "agent" && owner.id.trim() !== "") participants.add(owner.id);   // 创建者即参与者
  if (executorAgentId !== undefined && executorAgentId.trim() !== "") participants.add(executorAgentId); // 执行者自动参与（代建）
  for (const agentId of participants) {
    await ensureAgentProjectLayer(join(resolveHome(), "agents", agentId, "projects", id));
  }
  // 用户侧同步补齐（Task 0035 · P14：用户给 Agent 添加的项目，用户自己也有一份，§4.2.1）。
  // 放在**全局注册**而不是 Agent 绑定：用户拿到的是全局项目；绑定是另一件事
  // （同一项目可以多个 Agent 绑、也可以没人绑）。同一路径的幂等返回（上面那个 for）不回补——
  // 那种情况目录通常已经在；真缺了由 `home:check` 报出来，不在这里做隐式修复。
  await ensureUserProjectLayerSafely(resolveHome(), id);
  return project;
}

/**
 * 用户侧补齐（`users/<uid>/projects/<pid>/`），**失败不阻断注册、但不静默**。
 *
 * 为什么失败不阻断：注册项目是 Agent 侧的主流程，用户层是"顺带的结构"；
 * 一个异常的用户目录不该让所有 Agent 都加不了项目。
 * 为什么不静默（backend 2.9）：失败要在日志里看得见，且 `home:check` 会把"缺目录"报出来——
 * 两条出口都不依赖人记得。
 */
async function ensureUserProjectLayerSafely(home: string, pid: string): Promise<void> {
  try {
    // 只给**真的存在**的用户建：没实体时不建（否则造出没有 user.json 的假用户目录）
    const uid = await existingUserId(home);
    if (uid === undefined) return;
    await ensureUserProjectLayer(userProjectDirOf(home, uid, pid));
  } catch (error) {
    void log.warn("registry", "ensureUserProjectLayer", "用户层项目目录补齐失败（不影响注册，home:check 会报）", {
      details: { pid, message: error instanceof Error ? error.message : String(error) },
    });
  }
}

/** 读全局项目；兼容旧调用（没有就按 path 注册）。 */
export async function ensureGlobalProject(path: string, preferredName: string | undefined, owner: ProjectOwner, executorAgentId?: string): Promise<GlobalProject> {
  return registerGlobalProject(path, preferredName, owner, executorAgentId);
}
