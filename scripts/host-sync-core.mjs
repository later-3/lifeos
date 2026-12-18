// host-sync 的判定与扫描（设计 0016 §2.4 排除表、§9 v6 双向对齐；Task 0070 P2）。
//
// 为什么判定与编排分开（backend 2.7）：三方比较是整件事里**唯一会覆盖别人改动**的地方，
// 它必须能穷举「一边变 / 两边变 / 删 / 新增 / 同内容」每一种组合；ssh / tar / curl 都在
// `host-sync.mjs` 里，这里只吃索引对象，所以测试跑得动、且不用真连对端。
//
// 三个不显然的决定（都有用例）：
// ① 排除表按「根锚定 / ** 前缀 / 无斜杠同名文件」三类语义匹配——`reference/` 只排家根那一个，
//    `projects/lifeos/reference/` 是文档，必须同步（见 HS-X1）。
// ② 运行中的会话文件（`POST /api/runtime/freeze` 之后的 running+starting）**不推不拉**，
//    且**不更新快照**——这一轮没对齐它，下次要重新看它一眼（见 HS-P5）。
// ③ SQLite 全家（`.db`/`-wal`/`-shm`）按组处理、以 mtime 新的一侧为准并整组覆盖：
//    只搬 `.db` 不搬 `-wal` 会得到「新库配旧 WAL」，那是会坏的（见 HS-P6）。
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

/** 快照文件的相对路径（**它自己不参与同步** → 在排除表里，见设计 §9）。 */
export const SNAPSHOT_NAME = "state/host-sync-state.json";

// 极简口径的白名单（2026-12-18 实测 3.28 MB / 671 文件）：只带"让另一端能起来并认识这家人"的东西。
// 为什么用 glob 而不是裸前缀：`--only agents` 会把 sessions（995 MB）与 Task 文档一起带上，
// 那正是「极简」要避开的东西；骨架只能按具体文件模式表达。
export const MINIMAL_ONLY = [
  "state/",
  "config/",
  "users/",
  "media/",
  "agents/*/agent.json",
  "agents/*/identity.md",
  "agents/*/AGENTS.md",
  "agents/*/avatar/",
  // 两层 tools/ 都同步（2026-12-18 architect 拍板）。
  // 说明书**真身**在 Agent × project 层（协议 §3.5 原文「放在该 Agent × project 层的 tools/ 下」；
  // ops 只挂 workspace → agents/ops/projects/workspace/tools/）。
  // Agent 层的 tools/ 现在只有模板索引，但以后放别的东西也能同步，保留这条。
  // 整棵 tools/ 都带上：说明书是「让对端的 Agent 看懂怎么用」，不含可执行产物。
  "agents/*/tools/",
  "agents/*/projects/*/tools/",
  "agents/*/projects/*/project.json",
  "agents/*/projects/*/AGENTS.md",
  "agents/*/projects/*/concept-space.md",
  "agents/*/projects/*/features/*/feature.json",
  "agents/*/projects/*/features/*/AGENTS.md",
  "agents/*/projects/*/features/*/tasks/*/task.md",
  "projects/*/project.json",
];

/**
 * 白名单对象（`--only` / `--minimal`）：为空 = 全都要（默认行为，与原来完全一致）。
 * 与排除表**正交**：先排除、再白名单——两个都可能拒，但只有白名单能"只要"。
 * 目录不筛（要靠它往下走），只在文件上判。
 */
export function createInclusionProfile({ only = [] } = {}) {
  const patterns = [...only];
  const compiled = patterns.map((pattern) => compileExclude(pattern));
  return {
    patterns,
    isEmpty: patterns.length === 0,
    includes(relPath) {
      if (patterns.length === 0) return true;
      const rel = normalizeRel(relPath);
      if (rel === "") return false;
      return compiled.some((re) => re.test(rel));
    },
  };
}

export const ALLOW_ALL = createInclusionProfile();

// 不同步的路径（设计 §2.4，唯一一处定义；`EXCLUDES` 与说明一一对应）。
// 匹配语义（本文件实现，非 gitignore 全语义）：
// - 以 `/` 结尾 → 目录模式，锚定家根，匹配该目录与全部后代；
// - 以双星加斜杠开头（如 `**/tasks/...`）→ 任意深度算起；
// - 不含 `/` 的非目录模式（`.DS_Store`）→ 任意深度的同名文件；
// - 其余 → 锚定家根的精确路径。
export const EXCLUDES = [
  "reference/", // 外部克隆缓存（≈16G，可再生）
  "logs/", // 本机运行日志
  "cache/", // 本机缓存
  "tmp/", // 一次性（含 tmp/home-clean-archive）
  "tmp_auto/", // 一次性
  "venv-mlx/", // ML 虚拟环境（机器本地）
  "**/.venv/", // Agent 工具自带的 Python 虚拟环境（机器本地；实测 2033 条 symlink + 115 MB，2026-12-18 用户拍板加入）
  "**/tasks/*/repo/", // 项目仓 worktree（代码，≈7G）
  "**/node_modules/", // 依赖工件（可 `pnpm install` 重建）；判据与家目录仓 `.lifeos/.gitignore:45` 的 `**/node_modules/` 同一条（2026-12-18 用户拍板）
  "state/dev-ports.json", // 每台端口分配不同
  "state/schedules/.runner.json", // 每台 runner 心跳（机器本地）
  SNAPSHOT_NAME, // 快照自身
  ".DS_Store", // 系统垃圾
  "._*", // macOS 的 AppleDouble 伴生文件（2026-12-18 实测：bsdtar 往 Linux 拷时自己生成了 166 个）
];

// 把一个排除模式编译成正则：也接受 `./x` / `/x` / `x/` 写法，重复调用无副作用。
export function compileExclude(pattern) {
  const isDir = pattern.endsWith("/");
  const body = isDir ? pattern.slice(0, -1) : pattern;
  const anyDepth = body.startsWith("**/");
  const rest = anyDepth ? body.slice(3) : body;
  const anchored = (anyDepth || isDir || rest.includes("/")) && !anyDepth;
  const middle = rest
    .split("/")
    .map((seg) => (seg === "**" ? ".*" : seg.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")))
    .join("/");
  const tail = isDir ? "(?:/.*)?" : "";
  return new RegExp(`^${anchored ? "" : "(?:.*/)?"}${middle}${tail}$`);
}

// 首批轻量预设（用户 2026-12-18 提的需求：“白天热点也能先做一次”）：
// 在基础排除表上再加三个大块且可重得的东西，剩 ≈ 1 GB 先对齐，其余回家 LAN 再补。
// - tasks 下每个 Task 的 home 目录（家目录工作区，≈4.1G）
// - tasks 下每个 Task 的 evidence 目录（过程证据，≈0.48G）
// - 家根的 .git（≈0.5G；双向时不可能合并，回家再做）
// 注：这个文件里凡是写排除模式的地方，一律用 `//` 行注释：`tasks/*/home` 这类串的中间
// 和 `**/` 的末尾都含块注释终止符（`*` `*` `/`），写在 /* */ 里会把注释提前截断（案例 C001）。
export const LITE_EXCLUDES = ["**/tasks/*/home/", "**/tasks/*/evidence/", ".git/"];

/**
 * 一个排除集合 = 基础表 + （可选）轻量预设 + 任意追加模式（`--exclude-extra`）。
 *
 * 为什么做成一个对象而不是给 `isExcluded` 加参数：扫描、三方比较、防御性检查用的**必须是同一套**，
 * 两个地方各自传参就会漂（一处忘传 → 把排除目录扫进来，或把该同步的跳过）。
 * 两个入口打印/落盘也吃同一份 `patterns`，用户看得到“本轮到底排了什么”。
 */
export function createExclusionProfile({ lite = false, extra = [] } = {}) {
  const patterns = [...EXCLUDES, ...(lite ? LITE_EXCLUDES : []), ...extra];
  const compiled = patterns.map((pattern) => compileExclude(pattern));
  return {
    patterns,
    extra,
    lite,
    isExcluded(relPath) {
      const rel = normalizeRel(relPath);
      if (rel === "") return false;
      return compiled.some((re) => re.test(rel));
    },
  };
}

/** 默认集合（不轻量、无追加）：未显式传 profile 的调用点都拿它。 */
export const DEFAULT_EXCLUSION = createExclusionProfile();

const normalizeRel = (relPath) => String(relPath).replace(/^\.\//, "").replace(/^\/+/, "").replace(/\/+$/, "");

/** 这个相对路径要不要同步（`false` = 要同步）。默认集合；要看轻量/追加请用 `createExclusionProfile`。 */
export function isExcluded(relPath) {
  return DEFAULT_EXCLUSION.isExcluded(relPath);
}

/**
 * 运行中的会话文件（`<ts>_<sessionId>.jsonl`，见 `src/agent-host.ts:508`）。
 * 用 `endsWith` 精确配对而不是解析文件名：会话 id 里没有 `_`，但时间戳前缀的形状不该由本脚本约定。
 */
export function isBusySessionFile(relPath, busySessionIds) {
  const rel = String(relPath);
  if (!/(^|\/)sessions\//.test(rel)) return false;
  for (const id of busySessionIds) if (rel.endsWith(`_${id}.jsonl`)) return true;
  return false;
}

/** `.db` 家族（含 `-wal` / `-shm` / `-journal`）→ 组名 = 主文件名；不是则 undefined。 */
export function sqliteGroupOf(relPath) {
  const m = /^(.*\.(?:db|sqlite|sqlite3))(-wal|-shm|-journal)?$/i.exec(String(relPath));
  return m === null ? undefined : m[1];
}

const BUSY_REASON = "这一轮正在跑的会话文件（不拷、快照保持原值，下次再对齐）";

/**
 * 三方对齐（A = 本机，B = 对端，S = 上次同步快照）。
 *
 * @param {{a?: Record<string, {h: string, s: number, m: number}>,
 *          b?: Record<string, {h: string, s: number, m: number}>,
 *          snapshot?: Record<string, {h: string, s: number, m: number}>,
 *          busySessionIds?: Iterable<string>,
 *          exclusion?: {isExcluded: (rel: string) => boolean},
 *          first?: "a"|"b"}} input
 * @returns {{push: {p: string, s: number}[], pull: {p: string, s: number}[],
 *            deleteOnA: string[], deleteOnB: string[],
 *            conflicts: {p: string, reason: string, a?: object, b?: object}[],
 *            skipped: {p: string, reason: string}[], unchanged: number, pruned: number,
 *            prunedPaths: string[],
 *            nextFiles: Record<string, {h: string, s: number, m: number}>}}
 */
export function planSync({ a = {}, b = {}, snapshot = {}, busySessionIds = [], exclusion = DEFAULT_EXCLUSION, first = undefined }) {
  if (first !== undefined && first !== "a" && first !== "b") {
    throw new Error(`first（权威端）只能是 a 或 b，收到 ${String(first)}`);
  }
  const busy = busySessionIds instanceof Set ? busySessionIds : new Set(busySessionIds);
  const plan = {
    push: [], pull: [], deleteOnA: [], deleteOnB: [], conflicts: [], skipped: [],
    unchanged: 0, pruned: 0, prunedPaths: [], resolvedByFirst: [], nextFiles: {},
  };

  const decideFile = (p) => {
    if (exclusion.isExcluded(p)) return; // 防御：索引不该含它；含了也不能动（否则 apply 会去碰 reference/）
    const A = a[p];
    const B = b[p];
    const S = snapshot[p];

    if (isBusySessionFile(p, busy)) {
      plan.skipped.push({ p, reason: BUSY_REASON });
      if (S !== undefined) plan.nextFiles[p] = S;
      return;
    }

    // 两边都没有：只在快照里残留 → 一起删掉的痕迹，剪掉即可
    if (A === undefined && B === undefined) {
      if (S !== undefined) {
        plan.pruned += 1;
        plan.prunedPaths.push(p);
      }
      return;
    }

    if (A !== undefined && B !== undefined) {
      if (A.h === B.h) { // 内容一致（可能是两边改成同一份）：采纳，不需要拷
        plan.unchanged += 1;
        plan.nextFiles[p] = B;
        return;
      }
      if (S !== undefined && A.h === S.h) { // 只有 B 变
        plan.pull.push({ p, s: B.s });
        plan.nextFiles[p] = B;
        return;
      }
      if (S !== undefined && B.h === S.h) { // 只有 A 变
        plan.push.push({ p, s: A.s });
        plan.nextFiles[p] = A;
        return;
      }
      plan.conflicts.push({
        p,
        reason: S === undefined ? "两边都有、内容不同，且不在上次快照里（判不出谁改的）" : "两边都改过且不同（不覆盖，等拍板）",
        a: A,
        b: B,
      });
      if (first !== undefined) {
        // 权威端解冲突（`--first`，2026-12-18 用户拍板）：冲突仍记录（可审计），但动作按权威端走。
        // 为什么不静默：清单照出，人扫一眼能发现"权威端不该赢的那条"。
        const winner = first === "a" ? A : B;
        const loserSide = first === "a" ? "B" : "A";
        (first === "a" ? plan.push : plan.pull).push({ p, s: winner.s });
        plan.resolvedByFirst.push({ p, winner: first, loserSide });
        plan.nextFiles[p] = winner;
        return;
      }
      if (S !== undefined) plan.nextFiles[p] = S;
      return;
    }

    if (A !== undefined) { // 只有 A 有
      if (S !== undefined && A.h === S.h) { // B 删了、A 没改 → 传播删除（删的是 A 这一侧）
        plan.deleteOnA.push(p);
        return;
      }
      if (S === undefined) { // 新增
        plan.push.push({ p, s: A.s });
        plan.nextFiles[p] = A;
        return;
      }
      plan.conflicts.push({ p, reason: "对端删了、本端又改过（不覆盖，等拍板）", a: A });
      if (first !== undefined) {
        // 权威端保留 → 推过去；权威端已删 → 把本端也删掉
        if (first === "a") {
          plan.push.push({ p, s: A.s });
          plan.resolvedByFirst.push({ p, winner: "a", loserSide: "B" });
          plan.nextFiles[p] = A;
        } else {
          plan.deleteOnA.push(p);
          plan.resolvedByFirst.push({ p, winner: "b", loserSide: "A" });
        }
        return;
      }
      plan.nextFiles[p] = S;
      return;
    }

    // 只有 B 有
    if (S !== undefined && B.h === S.h) { // A 删了、B 没改 → 删 B 这一侧
      plan.deleteOnB.push(p);
      return;
    }
    if (S === undefined) {
      plan.pull.push({ p, s: B.s });
      plan.nextFiles[p] = B;
      return;
    }
    plan.conflicts.push({ p, reason: "本端删了、对端又改过（不覆盖，等拍板）", b: B });
    if (first !== undefined) {
      if (first === "b") {
        plan.pull.push({ p, s: B.s });
        plan.resolvedByFirst.push({ p, winner: "b", loserSide: "A" });
        plan.nextFiles[p] = B;
      } else {
        plan.deleteOnB.push(p);
        plan.resolvedByFirst.push({ p, winner: "a", loserSide: "B" });
      }
      return;
    }
    plan.nextFiles[p] = S;
  };

  /** SQLite 组：不能合并 → 以 mtime 新的一侧为准，整组覆盖（连 `-wal`/`-shm` 一起）。 */
  const decideSqlite = (members) => {
    const onA = members.filter((p) => a[p] !== undefined);
    const onB = members.filter((p) => b[p] !== undefined);
    if (onA.length === 0 && onB.length === 0) {
      if (members.some((p) => snapshot[p] !== undefined)) {
        plan.pruned += 1;
        plan.prunedPaths.push(members[0]);
      }
      return;
    }
    const identical = onA.length === onB.length && onA.every((p) => b[p] !== undefined && b[p].h === a[p].h);
    if (identical) {
      plan.unchanged += 1;
      for (const p of onA) plan.nextFiles[p] = a[p];
      return;
    }
    const takeA = onB.length === 0
      || (onA.length > 0 && Math.max(...onA.map((p) => a[p].m)) > Math.max(...onB.map((p) => b[p].m)));
    if (takeA) {
      for (const p of onA) {
        plan.push.push({ p, s: a[p].s });
        plan.nextFiles[p] = a[p];
      }
      for (const p of onB) if (a[p] === undefined) plan.deleteOnB.push(p); // 对端的旧 WAL 必须删
      return;
    }
    if (onA.length === 0) {
      for (const p of onB) {
        plan.pull.push({ p, s: b[p].s });
        plan.nextFiles[p] = b[p];
      }
      return;
    }
    const newestA = Math.max(...onA.map((p) => a[p].m));
    const newestB = Math.max(...onB.map((p) => b[p].m));
    if (newestA < newestB) {
      for (const p of onB) {
        plan.pull.push({ p, s: b[p].s });
        plan.nextFiles[p] = b[p];
      }
      for (const p of onA) if (b[p] === undefined) plan.deleteOnA.push(p);
      return;
    }
    plan.conflicts.push({
      p: members[0],
      reason: "二进制库在同一时刻（mtime 相同）内容不同：不能合并，也不会替你选一个",
      a: a[members[0]],
      b: b[members[0]],
    });
  };

  const groups = new Map();
  for (const p of new Set([...Object.keys(a), ...Object.keys(b), ...Object.keys(snapshot)])) {
    const group = sqliteGroupOf(p);
    if (group === undefined) {
      decideFile(p);
      continue;
    }
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(p);
  }
  for (const members of groups.values()) decideSqlite(members);

  return plan;
}

/**
 * 单向镜像的计划（`--from a|b` 时用；语义等同 `rsync -a --delete`，但作用在"排除表过滤后的集合"上）。
 *
 * 与 `planSync` 共用两条硬约束：**排除表**（同一个 profile 对象）与**运行中的会话文件**（不推不拉不删、也不写快照）。
 * 后者是 2026-12-18 首次真跑前补的：单向模式原来完全不跳过，会把自己这一轮正在写的 jsonl 拷过去半截。
 */
export function planOneWay({ from, a = {}, b = {}, busySessionIds = [], exclusion = DEFAULT_EXCLUSION }) {
  if (from !== "a" && from !== "b") throw new Error(`planOneWay 的 from 只能是 a 或 b，收到 ${String(from)}`);
  const busy = busySessionIds instanceof Set ? busySessionIds : new Set(busySessionIds);
  const plan = {
    push: [], pull: [], deleteOnA: [], deleteOnB: [], conflicts: [], skipped: [],
    unchanged: 0, pruned: 0, prunedPaths: [], resolvedByFirst: [], nextFiles: {},
  };
  const source = from === "a" ? a : b;
  const target = from === "a" ? b : a;
  for (const p of new Set([...Object.keys(source), ...Object.keys(target)])) {
    if (exclusion.isExcluded(p)) continue;
    if (isBusySessionFile(p, busy)) {
      plan.skipped.push({ p, reason: BUSY_REASON });
      continue;
    }
    const fromEntry = source[p];
    const toEntry = target[p];
    if (fromEntry === undefined) {
      if (toEntry !== undefined) (from === "a" ? plan.deleteOnB : plan.deleteOnA).push(p);
      continue;
    }
    plan.nextFiles[p] = fromEntry;
    if (toEntry === undefined || toEntry.h !== fromEntry.h) {
      (from === "a" ? plan.push : plan.pull).push({ p, s: fromEntry.s });
    } else {
      plan.unchanged += 1;
    }
  }
  return plan;
}

/**
 * 锁是否已过期（判断依据：PID 活着且未超时 → 有效）。
 *
 * 为什么要这把锁（2026-12-18 实测）：我先后台起了一次同步、又在前台起了一次，
 * 两个实例各自 freeze/unfreeze 两端 → 后一个看到"原本就是冻结的"，于是结束后**不会解冻**
 * （它以为是别人冻的），前台那次还在并发扫描里被掐断。单写者工具必须自己保证单实例。
 */
export function lockIsStale(lock, { nowMs = Date.now(), ttlMs = 2 * 60 * 60 * 1000, isAlive = () => true } = {}) {
  if (lock === undefined || lock === null) return true;
  if (typeof lock.pid !== "number" || typeof lock.startedAt !== "number") return true;
  if (nowMs - lock.startedAt > ttlMs) return true;   // 超时：进程可能僵死/机器重启过
  return isAlive(lock.pid) !== true;                 // 进程不在了 → 残留锁，可接管
}

/**
 * 把计划里的"变化"拆成三档：普通文件 / 运行态（家目录的运行态目录下）/ SQLite 组。
 *
 * 为什么必须拆（2026-12-18 实测，两次推进）：
 * ① 先发现 guest.db 组每次都变（服务器在写 WAL）→ "0 项变化"不可达；
 * ② 拆出 SQLite 后复跑仍有 7 条，全是运行态目录下的 notices/*.json、ui.json、
 *    session-views.json、payload-limits.json —— 活着的服务一直在写它。
 * 所以验收判据只能是"普通文件 0 变化"；其余两档如实单列，不参与判定。
 */
export function summarizeDeltas(plan) {
  const classify = (rel) => {
    if (sqliteGroupOf(rel) !== undefined) return "sqlite";
    if (rel === "state" || rel.startsWith("state/")) return "runtime";
    return "plain";
  };
  const split = (list) => {
    const names = list.map((item) => (typeof item === "string" ? item : item.p));
    const out = { total: names.length, plain: 0, runtime: 0, sqlite: 0 };
    for (const name of names) out[classify(name)] += 1;
    return out;
  };
  const push = split(plan.push);
  const pull = split(plan.pull);
  const deleteOnA = split(plan.deleteOnA);
  const deleteOnB = split(plan.deleteOnB);
  const sum = (key) => push[key] + pull[key] + deleteOnA[key] + deleteOnB[key];
  return {
    push, pull, deleteOnA, deleteOnB,
    plainChanges: sum("plain"),
    runtimeChanges: sum("runtime"),
    sqliteChanges: sum("sqlite"),
  };
}

export function sha256OfBuffer(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

export async function sha256OfFile(file) {
  const hash = createHash("sha256");
  await new Promise((resolve, reject) => {
    const stream = createReadStream(file);
    stream.on("error", reject);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", resolve);
  });
  return hash.digest("hex");
}

/**
 * 扫一遍家目录（排除表在这里生效；目录级剪枝，`reference/` 根本不会被走进去）。
 * 不读内容时传 `{ hash: false }`（`--paths-only`，用于在真实家根上验证排除表）。
 */
export async function scanHome(root, { hash = true, exclusion = DEFAULT_EXCLUSION, inclusion = ALLOW_ALL } = {}) {
  const files = {};
  const pending = []; // 待哈希的相对路径（两阶段：先 stat 拿 s/m，再并发算 h）
  const stats = { files: 0, dirs: 0, excluded: 0, bytes: 0 };
  const unsupported = [];

  const walk = async (absDir, relDir) => {
    let entries;
    try {
      entries = await readdir(absDir, { withFileTypes: true });
    } catch (err) {
      if (err.code === "ENOENT") return;
      throw new Error(`扫描 ${absDir} 失败：${err.code ?? err.message}`);
    }
    for (const entry of entries) {
      const rel = relDir === "" ? entry.name : `${relDir}/${entry.name}`;
      if (exclusion.isExcluded(rel)) {
        stats.excluded += 1;
        continue;
      }
      // 白名单只筛文件：目录必须照进，否则根本走不到它下面的目标
      if (!entry.isDirectory() && !inclusion.includes(rel)) {
        stats.notRequested = (stats.notRequested ?? 0) + 1;
        continue;
      }
      if (rel.includes("\n")) { // tar -T 是按行读的：换行名必须显式拒绝，不能静默漏
        unsupported.push({ p: rel, why: "newline-in-name" });
        continue;
      }
      // U+FFFD（EF BF BD）= 解码损坏的痕迹：磁盘字节与扫描字符串已经对不上，
      // 这类路径**永远无法被 tar/stat 复核**（实测 118 条 Cannot stat 全是它）。
      // 它们是早期故障轮次提取出的损坏名，属于机器本地坏账——不同步、报告出来人工清理。
      if (rel.includes("\uFFFD")) {
        unsupported.push({ p: rel, why: "corrupted-name-ufffd" });
        continue;
      }
      const abs = join(absDir, entry.name);
      if (entry.isDirectory()) {
        stats.dirs += 1;
        await walk(abs, rel);
        continue;
      }
      if (entry.isSymbolicLink()) {
        unsupported.push({ p: rel, why: "symlink" });
        continue;
      }
      if (!entry.isFile()) {
        unsupported.push({ p: rel, why: "not-a-regular-file" });
        continue;
      }
      if (!hash) { // 只验证路径（排除表）时不 stat：几万个文件的 stat 会让这一趟从秒级变几十秒
        files[rel] = { s: 0, m: 0 };
        stats.files += 1;
        continue;
      }
      try {
        const info = await stat(abs);
        files[rel] = { s: info.size, m: Math.round(info.mtimeMs), h: undefined };
        pending.push(rel);
        stats.files += 1;
        stats.bytes += info.size;
      } catch (err) {
        unsupported.push({ p: rel, why: `unreadable:${err.code ?? err.message}` });
      }
    }
  };

  await walk(root, "");

  /*
   * 哈希阶段：**并发**，不是逐个 await。
   * 实测（2026-12-18，Mac，329,693 个文件 / 6.6 GB）：逐个 await 要 **79.8s**（≈83 MB/s）；
   * 这几乎全是「小文件的 syscall 往返」，与 CPU/磁盘带宽关系不大——同步得跑两遍（扫 + 传），
   * 一遍就快两分钟的话，没人愿意在跟同步 Agent 说话时反复跑。并发 16 后见 HS-SC1 的量级。
   */
  const queue = pending.slice();
  const workerCount = Math.max(1, Math.min(16, queue.length));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    for (;;) {
      const rel = queue.pop();
      if (rel === undefined) return;
      try {
        files[rel].h = await sha256OfFile(join(root, rel));
      } catch (err) {
        delete files[rel];
        stats.files -= 1;
        unsupported.push({ p: rel, why: `unreadable:${err.code ?? err.message}` });
      }
    }
  }));

  return { root, files, stats: { ...stats, unsupported } };
}

/** 读快照。没有 = undefined（首次同步的正常分支）；坏了必须抛（静默当空会把"两边都改"全变假冲突）。 */
export async function readSnapshot(file) {
  let text;
  try {
    text = await readFile(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return undefined;
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`快照文件不是合法 JSON：${file}（确认它该不该存在：重建请先移走它）`);
  }
  if (typeof parsed !== "object" || parsed === null || typeof parsed.files !== "object" || parsed.files === null) {
    throw new Error(`快照文件结构不对（缺 files 对象）：${file}`);
  }
  return { version: parsed.version ?? 1, updatedAt: parsed.updatedAt, a: parsed.a, b: parsed.b, files: parsed.files };
}

/** 写快照：tmp + rename 原子替换、0600、键排序（两次同步的 diff 才稳定）。 */
export async function writeSnapshot(file, { a, b, files }) {
  const sorted = {};
  for (const p of Object.keys(files).sort()) {
    const item = files[p];
    sorted[p] = { h: item.h, s: item.s, m: item.m };
  }
  const body = {
    version: 1,
    updatedAt: new Date().toISOString(),
    ...(a === undefined ? {} : { a }),
    ...(b === undefined ? {} : { b }),
    files: sorted,
  };
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, `${JSON.stringify(body)}\n`, { mode: 0o600 });
  await rename(tmp, file);
}

/**
 * 从 tar 的 stderr 里解析「打包时已不存在」的条目（bsdtar/GNU tar 同一句式）。
 * 只认 `Cannot stat: No such file or directory`——其它错误（权限等）不能混进来当缺失。
 * （2026-12-19：pop-os 是 active 后端，扫描与打包之间文件可能被移动/重命名；
 * 单条缺失不该判死整批——tar 本来就会跳过缺失、照常打包其余。）
 */
export const missingPathsFromTarStderr = (stderr) => {
  const out = [];
  for (const line of String(stderr ?? "").split("\n")) {
    const m = /^(?:tar: )?(.+?): (?:Warning: )?Cannot stat: No such file or directory$/.exec(line.trim());
    if (m !== null) out.push(m[1]);
  }
  return out;
};
