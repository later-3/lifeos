// Agent 生命周期：创建 / 归档（2026-10-19 用户拍板：先做创建与删除；删除 = 归档，可恢复；至少保留 1 个）。
// 工具（lifeos_agent_create / lifeos_agent_delete）与 HTTP 接口共用这一份实现
// （foundation §2：业务逻辑下沉模块，HTTP 层只是薄适配）。不自己造工具循环——工具由 Pi 承载。
//
// 事实（本文件是唯一写入点）：
// - 一个 Agent = 一个目录 `agents/<id>/`（目录名 = id = URL 那一段，slug 规则见 foundation §5.1）；
// - 创建 = 建目录 + agent.json + identity.md 骨架 + workspace 骨架（project.json / AGENTS.md / daily / cases / todo）；
//   **不写 defaultSessionId**（出厂预置会话只随 lifeosagent 模板，协议 §12.2）；不建 avatar/（自动头像按 id 推导）。
// - 归档 = agent.json 写 `archivedAt`：列表与详情都不再返回它，目录与会话/记录**全部保留**（可恢复：删掉该字段）。
// - 护栏：出厂 Agent（超级管理员，唯一能分配工具权限）不可归档（admin_agent，先于其它检查）；
//   有会话正在跑 → 拒绝（同删除会话的 409）；非归档 Agent 只剩 1 个 → 拒绝（保留最后一个）。
import { randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { resolveHome } from "./home.ts";
import { entityId, uniqueId } from "./segments.ts";
import { broadcast } from "./events.ts";
import { runningOf } from "./session-runtime.ts";
import { LIFE_AGENT_ID } from "./tool-policy.ts";
import { ensureAgentLayer, ensureAgentProjectLayer } from "./project-skeleton.ts";
import { ensureDefaultTask } from "./tasks.ts";
import { ensureOwnerUser } from "./identity.ts";
import { insertEntityOrigin, deleteEntityOrigin } from "./entity-origin.ts";
import { ensureHumanSkeleton } from "./human-skeleton.ts";

/**
 * 实体种类（T1 · 0060）：`ai` = 助手（缺省），`human` = 人（owner / 将来的人用户）。
 *
 * 只做身份地基：`kind` 只加在**读**侧（老 `agent.json` 没有这个字段，读时按 `ai`，**不补写**）；
 * “什么算 Agent”仍然只有 `listAgents()` 一处判据（移除 human）——“名册”是 `listEntities()`。
 */
export type AgentKind = "ai" | "human";

/** agent.json 的唯一形状（读/写共用；已删设计的遗留字段读到就剥、不再写回，清单见 `LEGACY_AGENT_FIELDS`）。 */
export type AgentDefinition = {
  schemaVersion?: 1;
  id: string;
  name: string;
  description?: string;
  /**
   * 实体种类（T1 · 0060）：`ai` = 助手（**缺省**，老文件没有这个字段），`human` = 人。
   * 读时缺省按 `ai`（`agentKindOf`）；**不向老文件补写**。
   */
  kind?: AgentKind;
  defaultProjectId?: string;
  defaultSessionId?: string;
  hiddenProjectIds?: string[];
  archivedAt?: string;
  /** 图片头像（缺省 = 首字母色块）。写入唯一实现见 `src/avatar.ts`。 */
  avatar?: { kind: "image"; file: string; revision: number };
  /**
   * 工具权限设置（Task 0072）： 额外开 admin 档工具， 关掉已有工具。
   * 缺省 = 按策略表（all 全有、admin 只有超级管理员）。
   */
  tools?: { granted?: string[]; denied?: string[] };
  /**
   * 对外访问开关（场景一 M1）：`enabled: true` 才允许被写进邀请码的 `allowed`、
   * 才允许访客在自己的 scope 里使用它。缺省 = 没开（`false` 的语义）。
   * 写入唯一实现：`PUT /api/agents/:id/external`（`src/guest/routes.ts`）+ `writeAgent`。
   */
  external?: { enabled: boolean };
};
export type AgentRecord = AgentDefinition;
export type AgentError = { code: string; message: string; status: 400 | 404 | 409 };

const agentsRoot = () => join(resolveHome(), "agents");
const agentDir = (id: string) => join(agentsRoot(), id);
const isSlug = (id: string) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(id);

const readJson = async (path: string): Promise<Record<string, unknown> | undefined> =>
  readFile(path, "utf8").then((text) => JSON.parse(text) as Record<string, unknown>, () => undefined);

/** 写 JSON（原子替换 + 0600），目录按 0700 建。 */
async function writeJson(path: string, data: unknown): Promise<void> {
  const tmp = `${path}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  await rename(tmp, path);
}

/**
 * name → slug（目录名 / URL id）。
 *
 * **2026-11-02 改（Task 0015 · T10）**：不再静默生成随机后缀。
 *
 * 旧行为：中文名转不出 slug → `agent-3f9a`。用户明确说"看不懂"。随机后缀等于把
 * "这个 Agent 是谁"永久藏起来，而且**改不了**（id 稳定）。现在：
 * - ASCII 名字 → 正常 slug；
 * - 非 ASCII（中文等）→ 抛错，由调用方要求用户给英文/拼音名（或让创建界面把 id 作为可见字段）。
 *
 * 保留 `slugify` 这个导出名（既有调用方与测试用它）；语义变为"合法就返回，不合法就抛"。
 */
export function slugify(name: string): string {
  const result = entityId(name, "url");
  if (!result.ok) throw new AgentSlugError(result.message);
  return result.id;
}

/** 无法从名字得出合法 id（非 ASCII / 空 / 全是符号）。调用方应提示用户给英文名，而不是静默造随机 id。 */
export class AgentSlugError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentSlugError";
  }
}

/** 扫描全部 Agent（含已归档：查重与"最后一个"判断都要看全量）。 */
async function allAgents(): Promise<Array<{ id: string; record: AgentRecord }>> {
  const entries = await readdir(agentsRoot(), { withFileTypes: true }).catch(() => []);
  const out: Array<{ id: string; record: AgentRecord }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const raw = await readJson(join(agentsRoot(), entry.name, "agent.json"));
    if (raw !== undefined && typeof raw.id === "string") out.push({ id: entry.name, record: raw as AgentRecord });
  }
  return out;
}

/**
 * 实体种类判定（**唯一判据**）：只有字面 `"human"` 是人，其余（缺省 / 未知值）按 `ai`。
 * 读侧缺省就是这条函数，不在各处写 `record.kind ?? "ai"`。
 */
export const agentKindOf = (record: { kind?: unknown }): AgentKind =>
  record.kind === "human" ? "human" : "ai";

/**
 * 未归档的 **AI 助手**（`GET /api/agents` 与全局工作台共用**这一份**口径）。
 *
 * 为什么提成导出：`/api/tasks` 与 `/api/projects` 也需要列举 Agent，而
 * `specs/code/api/api.md` 2.7 要求同一个对象只有一处实现——各自 `readdir(agents/)` 再各自判
 * `archivedAt` 就是两份口径，第三个入口（工作台）一定会与列表漂移。
 *
 * T1 · 0060：**人的实体（`kind:"human"`）不在这里**——它只在 `listEntities()` 的名册里。
 * 既有 8 个调用点（工作台 / 邀请码 scope / 房间显示名 / `/api/agents` …）行为因此完全不变。
 */
export async function listAgents(): Promise<AgentDefinition[]> {
  return (await allAgents())
    .filter((entry) => entry.record.archivedAt === undefined && agentKindOf(entry.record) === "ai")
    .map((entry) => entry.record);
}

/**
 * 未归档的**实体名册**（ai + human，T1 · 0060）：给 `GET /api/entities` 用。
 * 形状与 `listAgents()` 相同（原始 `agent.json` 记录）；human 记录自带 `kind:"human"`。
 */
export async function listEntities(): Promise<AgentDefinition[]> {
  return (await allAgents())
    .filter((entry) => entry.record.archivedAt === undefined)
    .map((entry) => entry.record);
}

/**
 * 确保 **owner 的人实体**存在（幂等，T1 · 0060）。
 *
 * - id = `ensureOwnerUser().id`（`u-…`，天然满足 slug 规则）；name = owner username；`kind:"human"`；
 * - **只建目录 + agent.json**：不建 identity.md / projects 骨架 / 默认 Task（那是 AI 模板；人的会话骨架归 T2）；
 * - 已存在则**原样返回**（不覆盖用户改过的 name / avatar）。
 *
 * 只在需要时调用（`GET /api/entities` 调前一次）；不在启动流程里建，避免无用到的地方产生副作用。
 */
export async function ensureOwnerEntity(): Promise<{ id: string; name: string; created: boolean }> {
  const owner = ensureOwnerUser();
  const existing = await readAgent(owner.id);
  let record: AgentDefinition;
  let created = false;
  if (existing !== undefined) {
    // T1 建过的"老的人实体"：agent.json 原样保留（不覆盖用户改过的 name/avatar），
    // 但骨架还要补齐（0064：同构只做了一半）。
    record = existing;
  } else {
    await mkdir(agentDir(owner.id), { recursive: true, mode: 0o700 });
    // 继承链（Task 0001 · P0-D）：有 user.json 的 name 用之（真实显示名，迁移后仍在）→
    // 否则 identity username（'owner'）——一次性继承，之后实体是唯一载体、user.json 停写 name。
    let name = owner.username;
    try {
      const inherited = JSON.parse(await readFile(join(resolveHome(), "users", owner.id, "user.json"), "utf8")) as Record<string, unknown>;
      if (typeof inherited.name === "string" && inherited.name.trim() !== "") name = inherited.name.trim();
    } catch { /* 无 user.json / 坏 JSON：走 identity username */ }
    record = { schemaVersion: 1, id: owner.id, name, kind: "human" };
    await writeAgent(record);
    created = true;
  }
  // 骨架（0064）：identity / specs / cases / flywheel / memory —— 幂等、create-only，
  // 已存在的一律不覆盖（用户改过的内容一个字都不动）。
  await ensureHumanSkeleton(agentDir(owner.id), record.name);
  // （写操作闭环广播由 writeAgent 本体承担——Task 0006：避免双广播。）
  if (created) {
    // 写操作闭环（Task 0006 · architect 单次广播用例）：首建**恰一次** agents_changed——
    // writeAgent 本体已恢复静默（其调用方里只有改名路径需要广播），创建的广播在这里显式发。
    broadcast({ type: "agents_changed" });
  }
  return { id: record.id, name: record.name, created };
}

export type CreateAgentInput = { name: string; description?: string };

// 与模板 identity.md 同构（标题结构照搬；正文留给用户/Agent 填，不复制 Life Agent 的个人内容）
const identitySkeleton = (name: string) => `# ${name}

（一句话：这个 Agent 是谁、长期负责什么。）

## 身份

- 名称：${name}
- 角色：（待填）

## 人格

- （待填：口吻、风格、协作边界。）
`;

/** 创建一个 Agent（原子性：中途失败就删掉半成品目录）。 */
export async function createAgent(input: CreateAgentInput): Promise<
  { id: string; name: string; dir: string; created: boolean } | AgentError
> {
  // 与 PUT /api/agents/:id 校验一致（不要多不要少）：name 非空截 60、description 截 300
  const name = (input.name ?? "").trim().slice(0, 60);
  if (name === "") return { code: "invalid_name", message: "name 不能为空", status: 400 };
  const description = input.description !== undefined ? input.description.trim().slice(0, 300) : undefined;
  // 按 name 幂等（create-or-return）：同名且未归档 → 直接返回已有的，不再造第二个实体。
  // 参照声明式创建的通行做法（kubectl apply / Terraform：name 是唯一键，重复调用不改结果）——
  // 工具被模型调用时会重试，非幂等就会留下重复 Agent（真实发生过）。
  const live = (await allAgents()).find((entry) => entry.record.archivedAt === undefined
    && agentKindOf(entry.record) === "ai"   // T1 · 0060：人实体不参与“AI 同名幂等”（否则建 AI 会静默返回人）
    && entry.record.name === name);
  if (live !== undefined) {
    return { id: live.id, name: live.record.name, dir: agentDir(live.id), created: false };
  }
  const generated = entityId(name, "url");
  if (!generated.ok) return { code: "needs_ascii_name", message: generated.message, status: 400 };
  const existing = new Set((await allAgents()).map((entry) => entry.id));
  const id = uniqueId(generated.id, existing);
  if (!isSlug(id)) return { code: "invalid_id", message: "无法从 name 生成合法 id", status: 400 };

  const dir = agentDir(id);
  try {
    try {
      await mkdir(dir, { mode: 0o700 });                    // 非递归：目录已存在就报错（recursive 会静默复用别人目录）
    } catch (error) {
      if (await stat(dir).catch(() => undefined) !== undefined) {
        return { code: "id_taken", message: `目录已存在：${id}`, status: 400 };
      }
      throw error;                                          // 其它错误：外层 catch 回滚半成品
    }
    // 结构（协议 §4、§5）：Agent 本身（配置、身份、独有工具与记忆）+ 默认项目 workspace（Agent × 项目）
    // + 它的默认 Task（协议 §6.1）。说明文字全部来自协议目录的骨架模板，代码不另写。
    const record: AgentRecord = {
      schemaVersion: 1, id, name,
      ...(description !== undefined && description !== "" ? { description } : {}),
      defaultProjectId: "workspace",
    };
    await writeJson(join(dir, "agent.json"), record);
    // E1 拥有关系（Task 0001 · P0-B/C）：agent.json 落盘成功后**立刻** insert；
    // insert 失败会抛进外层 catch → 实体目录被整体回滚（同生共死，不留无主实体）。
    // 仅 ai：createAgent 只建 ai（human 实体走 ensureOwnerEntity，不打 E1）。
    insertEntityOrigin(id, ensureOwnerUser().id);
    // identity.md = Agent 结构的一部分，**只装骨架**（用户没批准过"传身份内容"的入口——见 C029）
    await writeFile(join(dir, "identity.md"), identitySkeleton(name), { encoding: "utf8", mode: 0o600 });
    await ensureAgentLayer(dir);
    const workspace = join(dir, "projects", "workspace");
    await ensureAgentProjectLayer(workspace);
    await ensureDefaultTask({ agentId: id, projectId: "workspace" });
    // 写操作必须闭环到 UI（用户 2026-10-19 点名）：在**共享写实现**里广播，工具/HTTP 两条入口都自动生效
    broadcast({ type: "agents_changed" });
    return { id, name, dir, created: true };
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => { /* 尽力回滚半成品 */ });
    // E1 鬼行补删（Task 0003 · M1）：insertEntityOrigin 在骨架步骤之前执行——它成功之后的
    // 任何一步失败（identity.md / ensureAgentLayer / ensureDefaultTask，实测：骨架模板缺失）
    // 都会留下"没有实体的归属行"。目录已回滚，E1 行必须跟着删（0003 M1）。
    try { deleteEntityOrigin(id); } catch { /* 补删失败不掩盖主错误 */ }
    return { code: "create_failed", message: error instanceof Error ? error.message : String(error), status: 400 };
  }
}

/**
 * 已删设计的遗留字段（Task 0002）：读到就剥、写回不带。
 * 清单只在这里出现一次，`readAgent` / `writeAgent` 两处共用（后端规范 2.7）。
 * - `boundProjectIds`：旧的项目绑定清单（已被 project 注册表取代）；
 * - `capabilities`：旧的能力位（Task 0072 整个删掉，工具权限是唯一闸）。
 */
const LEGACY_AGENT_FIELDS = ["boundProjectIds", "capabilities"] as const;

function withoutLegacy(record: Record<string, unknown>): Record<string, unknown> {
  const clean = { ...record };
  for (const key of LEGACY_AGENT_FIELDS) delete clean[key];
  return clean;
}

/** 读 agent.json（不存在/损坏 → undefined）；旧设计遗留字段顺手清掉（一次性、幂等）。 */
export async function readAgent(id: string): Promise<AgentDefinition | undefined> {
  const raw = await readJson(join(agentDir(id), "agent.json"));
  if (raw === undefined || typeof raw.id !== "string") return undefined;
  const clean = withoutLegacy(raw);
  if (Object.keys(clean).length !== Object.keys(raw).length) await writeAgent(clean as AgentDefinition);
  return clean as AgentDefinition;
}

/** 写回 agent.json（改名/项目列表变更等）：原子替换、0600；顺手剥掉旧设计残留字段。 */
export async function writeAgent(agent: AgentDefinition): Promise<void> {
  const clean = withoutLegacy(agent as unknown as Record<string, unknown>);
  await writeJson(join(agentDir(agent.id), "agent.json"), clean);
  // 广播**不在这里**（Task 0006 实现修正）：writeAgent 的调用方里只有两条**改名**路径需要广播，
  // 其余（绑定/解绑项目、迁移继承等）的广播计数有测试钉——在这里发会全数多播（实测 3 !== 2）。
  // 改名广播在两条改名调用点显式发：PUT /api/agents/:id 与 lifeos_agent_rename 工具。
}

/** 归档一个 Agent（= "删除"，可恢复）：写 archivedAt，目录与数据全部保留。 */
export async function archiveAgent(id: string): Promise<{ archived: string } | AgentError> {
  // E1（Task 0001 · P0-C）：归档**不删** entity_origin——归档可恢复，恢复时归属仍在；
  // 只有硬删实体才涉及 E1（本仓现无硬删入口）。此行为由 entity-origin 测试钉住。

  if (!isSlug(id)) return { code: "not_found", message: "找不到这个 Agent", status: 404 };
  const path = join(agentDir(id), "agent.json");
  const raw = await readJson(path);
  if (raw === undefined || typeof raw.id !== "string") return { code: "not_found", message: "找不到这个 Agent", status: 404 };
  // 出厂 Agent 是不可归档的管理员唯一性所系：先于「已归档 / 运行中 / 最后一个」拒绝，
  // 否则随便哪个 Agent 都能在它空闲时把它归档，之后没人能再分配工具权限。
  if (id === LIFE_AGENT_ID) {
    return { code: "admin_agent", message: `${id} 是超级管理员（唯一能分配工具权限的 Agent），不能归档`, status: 400 };
  }
  if (raw.archivedAt !== undefined) return { code: "not_found", message: "该 Agent 已归档", status: 404 };
  // T1 · 0060：人实体不按 Agent 归档（否则主人一不小心就把名册里的“人”删没了）。
  if (agentKindOf(raw as AgentDefinition) === "human") {
    return { code: "human_entity", message: "这是人的实体，不能按 Agent 归档", status: 400 };
  }
  if (runningOf(id).length > 0) return { code: "agent_running", message: "该 Agent 有会话正在运行，先等它结束", status: 409 };
  // “至少保留一个 Agent”只数 **ai**（人实体不是可派活的 Agent，T1 · 0060）。
  const alive = (await allAgents()).filter((entry) => entry.record.archivedAt === undefined
    && agentKindOf(entry.record) === "ai");
  if (alive.length <= 1) return { code: "last_agent", message: "至少保留一个 Agent", status: 400 };
  await writeJson(path, { ...raw, archivedAt: new Date().toISOString() });
  broadcast({ type: "agents_changed" });
  return { archived: id };
}
