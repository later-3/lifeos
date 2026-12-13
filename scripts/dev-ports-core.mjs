// 开发实例的端口分配与登记（Task 0016；登记键见 Task 0032 · S1 契约 §4；Task 0055 加 feature 段）。
// 为什么要有它：条文曾经把端口写死成 43130/5174，所有 Agent 照抄同一个号 → 同一台机器第二个实例必然撞车，
// supervisor 每秒 EADDRINUSE 崩溃重启、日志涨到 91 万行（共享层案例 C160）。
// 职责只有一件：把"号从哪里来"从人的记忆变成一次可登记、可复查的分配。
// 权威是活进程探测（真的能 listen 才算空闲）；登记表只回答"这个号属于哪个 Task"。
//
// ## 登记键为什么是 `<agentId>/<projectId>/<featureId>/<NNNN>`
//
// 协议 §3.7：Task ID **只在 Agent × Project × feature 内唯一**（2026-11-28 增补 feature 层）。
// 三段键（Task 0032）解决了"两个 Agent 的 0003 撞号"，但没跟上 feature：同一 Agent×Project 的
// 两个 feature 各有一条 0003 是合法的，而键里没有 feature 时它们被当成同一条 ——
// 真实事故（Task 0055）：frontend-developer 的 f-5x5c34tk4m3g/0003 占着 43145，
// f-ak1atrehekpe/0003 再 claim 时撞到同一个键，无法 claim。
// 新键与协议 §3.7 的**分支名**同构（`dev/<agent>/<project>/<feature>/<NNNN>`），
// 与 Task 0066 的 Task 路径消歧同一规则：feature 是 Task 身份的一部分。
// 三段键保留为**存量**（Task 0055 之前的登记）：读侧按 worktree 反推迁移，推不出的保留、仍可 release。
import { createServer } from "node:net";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** 保留号：用户实例所有，任何开发实例都不得占用（Task 0016 D2）。 */
export const RESERVED = { backend: [43120], web: [5173] };
/** 可分配号段（含两端）。 */
export const POOL = { backend: [43130, 43199], web: [5174, 5199] };

export const isReserved = (kind, port) => RESERVED[kind].includes(port);
export const inPool = (kind, port) => {
  const [lo, hi] = POOL[kind];
  return Number.isInteger(port) && port >= lo && port <= hi;
};

/** 真的能 listen 才算空闲：不靠 ps、不靠猜，PID 复用也不会骗人。 */
export function isPortFree(port, host = "127.0.0.1") {
  return new Promise((resolve) => {
    const server = createServer();
    server.once("error", () => resolve(false));
    server.once("listening", () => server.close(() => resolve(true)));
    server.listen(port, host);
  });
}

/**
 * 端口是否已被占用。**IPv4 与 IPv6 都要探**：Vite 默认监听 `[::1]`，
 * 只探 127.0.0.1 会把活着的实例判成"已停"（Task 0016 演练实测踩到）。
 */
export async function isPortBusy(port) {
  const [v4free, v6free] = await Promise.all([
    isPortFree(port, "127.0.0.1"),
    isPortFree(port, "::1").catch(() => true),
  ]);
  return !(v4free && v6free);
}

// ——————————————————————————————————————————————————————————————
// 登记键
// ——————————————————————————————————————————————————————————————

const TASK_ID = /^\d{4}$/;
/** 存量键（Task 0032 起、Task 0055 之前）：`<agentId>/<projectId>/<NNNN>`。只用于释放存量，不再新写。 */
const legacyTaskKeyOf = ({ agentId, projectId, taskId }) => `${agentId}/${projectId}/${taskId}`;

/**
 * 登记键 = `<agentId>/<projectId>/<featureId>/<NNNN>`。**只有这一处拼接**（读、写、迁移、CLI 全用它），
 * 否则某一条路径写成 `agent:project:feature:task` 就会出现"同一实例两个键"，那正是本任务要消灭的撞号。
 * `featureId` 必填：不知道 feature 的 claim 一律报错（见 claimPorts），不静默落一个临时键。
 */
export function taskKeyOf({ agentId, projectId, featureId, taskId }) {
  for (const [name, value] of [["agentId", agentId], ["projectId", projectId], ["featureId", featureId], ["taskId", taskId]]) {
    if (typeof value !== "string" || value.trim() === "") throw new Error(`登记键需要 ${name}`);
  }
  if (!TASK_ID.test(taskId)) throw new Error(`Task 编号必须是四位数字：${taskId}`);
  for (const [name, value] of [["agentId", agentId], ["projectId", projectId], ["featureId", featureId]]) {
    if (value.includes("/")) throw new Error(`${name} 不能含斜杠：${value}`);
  }
  return `${agentId}/${projectId}/${featureId}/${taskId}`;
}

/**
 * 登记键 → 归属（形状不对返回 undefined，**不猜**）。
 * 四段是现行键；三段是 Task 0055 之前的存量键（返回的对象没有 `featureId`，调用方据此区分）。
 */
export function parseTaskKey(key) {
  if (typeof key !== "string") return undefined;
  const parts = key.split("/");
  if (parts.length === 4) {
    const [agentId, projectId, featureId, taskId] = parts;
    if (agentId === "" || projectId === "" || featureId === "" || !TASK_ID.test(taskId ?? "")) return undefined;
    return { agentId, projectId, featureId, taskId };
  }
  if (parts.length === 3) {
    const [agentId, projectId, taskId] = parts;
    if (agentId === "" || projectId === "" || !TASK_ID.test(taskId ?? "")) return undefined;
    return { agentId, projectId, taskId };
  }
  return undefined;
}

/**
 * 从 worktree 路径反推归属。三种形状（协议 §6.5 + 两代迁移窗口）：
 *   `…/agents/<a>/projects/<p>/features/<fid>/tasks/<NNNN>-<标题>/(repo|home|evidence/…)`  现行
 *   `…/agents/<a>/projects/<p>/feature/<fid>/tasks/<NNNN>-<标题>/…`                          存量单数
 *   `…/agents/<a>/projects/<p>/tasks/<NNNN>-<标题>/(repo|home|evidence/…)`                     feature 层之前
 *
 * 两种合法工作区形态（协议 §3.7）：建 Task 自动建的 `repo/`，与 2026-11 之前历史 Task 的 `evidence/worktree`。
 * 反推不出 feature 就返回没有 `featureId` 的归属 —— 迁移时**保留旧键**（不静默丢弃正在跑的实例，Task 0055）。
 */
export function parseTaskRef(worktree) {
  /*
   * 目录名是 features（复数，协议 §6.5 / src/feature.ts 的公式）；
   * 修前这里写的是 /feature/（单数）→ parseTaskRef(真实路径) 恒为 null
   * （reviewer P2-5，既有缺陷：dev-port claim --worktree 真实路径 反推不出来）。
   * 单数也留着：存量登记表里可能保存过那个形状的路径，读侧不猜、两种都认。
   */
  const withFeature = /\/agents\/([^/]+)\/projects\/([^/]+)\/features?\/([^/]+)\/tasks\/(\d{4})-/.exec(worktree ?? "");
  if (withFeature !== null) {
    return { agentId: withFeature[1], projectId: withFeature[2], featureId: withFeature[3], taskId: withFeature[4] };
  }
  const legacy = /\/agents\/([^/]+)\/projects\/([^/]+)\/tasks\/(\d{4})-/.exec(worktree ?? "");
  if (legacy === null) return undefined;
  return { agentId: legacy[1], projectId: legacy[2], taskId: legacy[3] };
}

const statePath = (home) => join(home, "state", "dev-ports.json");
/** 登记表格式版本：3 = 四段键（Task 0055）；2 = 三段键（Task 0032）；1 = 裸编号。 */
const SCHEMA_VERSION = 3;
const empty = () => ({ schemaVersion: SCHEMA_VERSION, instances: {} });

/**
 * 存量迁移（一次性，幂等）：三段旧键 / 裸编号键 → 四段新键。
 *
 * - worktree 能反推出 **feature** 且与键里的 agent/project/task 一致 → 换成四段键，**端口不变**
 *   （同一实例重启用同一组号是这套工具的核心好处）；
 * - 三段旧键反推不出 feature（worktree 空 / 旧位置，如 `0020`/`0022`）→ **保留旧键**，仍可 release；
 * - 裸编号键（Task 0032 之前的格式）反推不出归属 → 丢弃（登记表只是"这张纸"，权威是活进程）。
 *
 * 返回 `{registry, migrated, kept, dropped, conflicts}`，纯函数（不读不写盘），便于穷举测试。
 */
export function migrateRegistry(instances) {
  const out = {};
  const migrated = [];
  const kept = [];
  const dropped = [];
  const conflicts = [];
  const entries = Object.entries(instances ?? {});
  // 先放四段键（它们权威），再迁旧键——否则 JSON 里旧键在前时会先迁移、再被四段键覆盖，
  // 结果对但“迁移成功”的记录是假的，而且顺序一换行为就变。
  for (const [key, entry] of entries) {
    const parsed = parseTaskKey(key);
    if (parsed?.featureId !== undefined) out[key] = { ...entry, ...parsed };
  }
  for (const [key, entry] of entries) {
    const parsed = parseTaskKey(key);
    if (parsed?.featureId !== undefined) continue;   // 已是四段键：只把归属字段补齐
    const ref = parseTaskRef(entry?.worktree);
    if (parsed !== undefined) {
      // 三段旧键：只有 worktree 反推出**同一条 Task 的 feature** 才迁移，不把别人的路径写成自己的。
      const sameTask = ref?.featureId !== undefined
        && ref.agentId === parsed.agentId && ref.projectId === parsed.projectId && ref.taskId === parsed.taskId;
      if (!sameTask) {
        out[key] = { ...entry, ...parsed };
        kept.push(key);
        continue;
      }
      const target = taskKeyOf(ref);
      if (out[target] !== undefined) { conflicts.push(`${key} → ${target}`); continue; }   // 已经有新键：新键权威
      out[target] = { ...entry, ...ref };
      migrated.push(`${key} → ${target}`);
      continue;
    }
    if (!TASK_ID.test(key) || ref?.featureId === undefined) { dropped.push(key); continue; }   // 无法归属
    const target = taskKeyOf(ref);
    if (out[target] !== undefined) { conflicts.push(`${key} → ${target}`); continue; }
    out[target] = { ...entry, ...ref };
    migrated.push(`${key} → ${target}`);
  }
  return { registry: { schemaVersion: SCHEMA_VERSION, instances: out }, migrated, kept, dropped, conflicts };
}

/**
 * 读登记表。**读到旧形状（三段键 / 裸编号）时顺手写回一次**（`persist` 默认开）：
 * 迁移必须真的落地，否则下次 `claim` 又看到旧键、两边各算一半。
 * 写是原子的（tmp + rename）且幂等（没东西可迁、版本也对时不再写），所以放在读路径上不会制造并发问题。
 */
export async function readRegistry(home, { persist = true } = {}) {
  let data;
  try {
    data = JSON.parse(await readFile(statePath(home), "utf8"));
  } catch {
    return empty();
  }
  if (data === null || typeof data !== "object" || typeof data.instances !== "object" || data.instances === null) return empty();
  const { registry, migrated, conflicts } = migrateRegistry(data.instances);
  const stale = migrated.length > 0 || conflicts.length > 0 || data.schemaVersion !== SCHEMA_VERSION;
  if (stale && persist) await writeRegistry(home, registry);
  return registry;
}

/** 原子写：先写临时文件再 rename，避免并发 claim 读到半个文件。 */
export async function writeRegistry(home, registry) {
  const path = statePath(home);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(registry, null, 2)}\n`, "utf8");
  await rename(tmp, path);
}

/**
 * 解析"要操作哪个实例"（claim / release 共用）。
 *
 * 四种说法，**都只落到一个键**：
 *  1. `key` 直接给（现行 `<a>/<p>/<fid>/<NNNN>`；三段旧键照收，只用于释放存量）；
 *  2. `agentId` + `projectId` + `featureId` + `taskId`；
 *  3. `agentId` + `projectId` + `taskId`（Task 0055 之前的说法，释放存量时仍可用）；
 *  4. 只给 `worktree`（自动反推；CLI 最省事的用法）。
 * 缺项就给可行动的报错，不猜（猜错的代价是操作到别的 Task 的端口上）。
 * claim 的 feature 要求不在这里加：这里只负责把说法解析成归属，claim 自己拒绝没有 feature 的 ref。
 */
export function resolveRef({ key, agentId, projectId, featureId, taskId, worktree }) {
  const feature = typeof featureId === "string" && featureId.trim() !== "" ? featureId.trim() : undefined;
  if (typeof key === "string" && key.trim() !== "") {
    const parsed = parseTaskKey(key.trim());
    if (parsed === undefined) {
      throw new Error(`--key 的形状应是 <agent>/<project>/<feature>/<NNNN>（旧键 <agent>/<project>/<NNNN> 只用于释放存量）：${key}`);
    }
    if (feature !== undefined) {
      if (parsed.featureId !== undefined && parsed.featureId !== feature) {
        throw new Error(`--key 的 feature（${parsed.featureId}）与 --feature（${feature}）不一致`);
      }
      return { ...parsed, featureId: feature };
    }
    return parsed;
  }
  if (typeof taskId === "string" && taskId.trim() !== "") {
    if (typeof agentId !== "string" || agentId.trim() === "" || typeof projectId !== "string" || projectId.trim() === "") {
      throw new Error(
        "只给 --task 不够：Task ID 只在 Agent × Project × feature 内唯一（协议 §3.7）。"
        + "请同时给 --agent / --project / --feature，或只给 --worktree 让工具从路径反推。",
      );
    }
    return { agentId: agentId.trim(), projectId: projectId.trim(), ...(feature !== undefined ? { featureId: feature } : {}), taskId: taskId.trim() };
  }
  const inferred = parseTaskRef(worktree ?? "");
  if (inferred === undefined) {
    throw new Error("无法确定是哪个 Task：给 --worktree <Task 工作区路径>，或 --agent/--project/--feature/--task 四项");
  }
  if (feature !== undefined && inferred.featureId !== undefined && inferred.featureId !== feature) {
    throw new Error(`--worktree 的 feature（${inferred.featureId}）与 --feature（${feature}）不一致`);
  }
  return { ...inferred, ...(feature !== undefined ? { featureId: feature } : {}) };
}

// ——————————————————————————————————————————————————————————————
// 分配 / 释放 / 清理 / 列表
// ——————————————————————————————————————————————————————————————

/**
 * 分配一组端口。已有登记且仍空闲 → 复用（同一 Task 重启用同一组号，便于记地址）。
 * 已被别的实例登记或实际占用 → 跳过。保留号永不分配。
 */
export async function claimPorts({ home, key, agentId, projectId, featureId, taskId, worktree = "", devHome, now = new Date().toISOString(), probe = isPortFree }) {
  const ref = resolveRef({ key, agentId, projectId, featureId, taskId, worktree });
  if (ref.featureId === undefined) {
    throw new Error(
      "登记键现在是 <agent>/<project>/<feature>/<NNNN>（协议 §3.7：Task 编号只在 feature 内唯一）："
      + "补 --feature <featureId>，或让 --worktree 指向 features/<fid>/tasks/<NNNN>/ 下的路径",
    );
  }
  const target = taskKeyOf(ref);
  const registry = await readRegistry(home);
  const previous = registry.instances[target];
  // "别人占的号"= 所有别的键下的端口。**不同 Agent 的同号 Task 是不同键**，所以不会互相排斥。
  const mine = new Set(Object.entries(registry.instances).filter(([id]) => id !== target).flatMap(([, e]) => [e.backend, e.web]));

  const pick = async (kind) => {
    const reuse = previous?.[kind];
    if (inPool(kind, reuse) && !mine.has(reuse) && await probe(reuse)) return reuse;
    const [lo, hi] = POOL[kind];
    for (let port = lo; port <= hi; port += 1) {
      if (isReserved(kind, port) || mine.has(port)) continue;
      if (await probe(port)) return port;
    }
    throw new Error(`${kind} 号段 ${lo}-${hi} 已无空闲端口（端口池满）`);
  };

  const backend = await pick("backend");
  const web = await pick("web");
  registry.instances[target] = {
    ...ref, backend, web, worktree, updatedAt: now,
    // 隔离家目录路径（优化 #117）：`worktree:devhome` 把 seed 家目录登记进来，`list` 能看全四件套。
    ...(devHome !== undefined && devHome !== "" ? { devHome } : {}),
  };
  await writeRegistry(home, registry);
  return { key: target, ...ref, backend, web, worktree, ...(devHome !== undefined && devHome !== "" ? { devHome } : {}) };
}

/** 只释放登记，不杀进程（杀进程用 `pnpm stop --port=`）。
 *
 * 四段键精确释放；**旧说法**（三段键 / 只给 agent+project+task）先试旧键本身，
 * 旧键已被迁移成四段时按**唯一命中**释放（与 releaseByTaskNumber 同一规则：唯一命中不算猜；
 * 跨 feature 同号时列出候选让你挑，不替你挑）。
 */
export async function releasePorts({ home, key, agentId, projectId, featureId, taskId, worktree }) {
  const ref = resolveRef({ key, agentId, projectId, featureId, taskId, worktree });
  const registry = await readRegistry(home);
  const drop = async (target) => {
    delete registry.instances[target];
    await writeRegistry(home, registry);
    return true;
  };
  if (ref.featureId !== undefined) {
    const target = taskKeyOf(ref);
    return target in registry.instances ? drop(target) : false;
  }
  const legacyKey = legacyTaskKeyOf(ref);
  if (legacyKey in registry.instances) return drop(legacyKey);
  const matches = Object.keys(registry.instances).filter((id) => {
    const parsed = parseTaskKey(id);
    return parsed?.agentId === ref.agentId && parsed?.projectId === ref.projectId && parsed?.taskId === ref.taskId;
  });
  if (matches.length > 1) {
    throw new Error(`${ref.agentId}/${ref.projectId}/${ref.taskId} 有 ${matches.length} 条（不同 feature）：请用 --key 指定其中一个 —— ${matches.join(" , ")}`);
  }
  return matches.length === 1 ? drop(matches[0]) : false;
}

/**
 * 按裸 Task 编号释放：登记表里**恰好一条**匹配时才释放（唯一命中不算猜），
 * 0 条或多条都报错并列出候选 —— 两个 Agent / 两个 feature 的同号 Task 同时存在时，替他挑一个就是撞号事故的开始。
 */
export async function releaseByTaskNumber({ home, taskId }) {
  if (!TASK_ID.test(taskId ?? "")) throw new Error(`Task 编号必须是四位数字：${taskId}`);
  const registry = await readRegistry(home);
  const matches = Object.entries(registry.instances).filter(([id, entry]) => (entry?.taskId ?? parseTaskKey(id)?.taskId) === taskId);
  if (matches.length === 0) return { released: false, key: undefined, candidates: [] };
  if (matches.length > 1) {
    const candidates = matches.map(([id]) => id);
    throw new Error(`${taskId} 有 ${candidates.length} 个实例（不同 Agent × Project × feature）：请用 --key 指定其中一个 —— ${candidates.join(" , ")}`);
  }
  const [target] = matches[0];
  delete registry.instances[target];
  await writeRegistry(home, registry);
  return { released: true, key: target, candidates: [target] };
}

/** 清理 pid 已死/端口已空的幽灵条目：登记表不占号，权威永远是活进程。 */
export async function prune({ home, probe = isPortFree }) {
  const registry = await readRegistry(home);
  const dropped = [];
  for (const [key, entry] of Object.entries(registry.instances)) {
    const alive = !(await probe(entry.backend)) || !(await probe(entry.web));
    if (!alive) { delete registry.instances[key]; dropped.push(key); }
  }
  if (dropped.length > 0) await writeRegistry(home, registry);
  return dropped;
}

/** 表格：一眼看出所有实例的 task / worktree / home / 端口 / 是否活着。 */
export async function listInstances({ home, probe = isPortFree }) {
  const registry = await readRegistry(home);
  const rows = [];
  for (const [key, entry] of Object.entries(registry.instances)) {
    const ref = parseTaskKey(key) ?? {};
    rows.push({
      key,
      taskId: ref.taskId ?? "—",
      agentId: ref.agentId ?? "—",
      projectId: ref.projectId ?? "—",
      featureId: ref.featureId ?? "—",
      worktree: entry.worktree || "—",
      devHome: entry.devHome ?? "—",
      backend: entry.backend,
      web: entry.web,
      backendAlive: !(await probe(entry.backend)),
      webAlive: !(await probe(entry.web)),
      updatedAt: entry.updatedAt ?? "—",
    });
  }
  return rows;
}
