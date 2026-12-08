// 一次性迁移：把**历史**派活关系补成父会话里的 `lifeos_child_link`（origin: "backfill"）。
//
// ## 为什么要有这一步
//
// 从 2026-12-07 起，`lifeos_send` / `lifeos_delegate` 才往父会话写子边。之前派过的活
// 只有子会话自己文件里的第 1 轮 origin（`initiatorSessionId`）——**父那一侧什么都没有**。
// 不补的话，前端的会话树对存量数据只能平铺：真实数据里 **22/26 条父边跨 Agent**，
// 全部依赖补出来的这一批。
//
// ## 为什么是启动迁移而不是手动脚本
//
// 手动脚本没人跑。启动迁移一次、写标记、之后不再扫 —— 与 `session-views` 的 `lastState` 回填
// 同一形态（`agent-host.ts` 的 `pruneSessionViewsOnce`）。
//
// ## 三条硬约束
//
// 1. **必须走 `appendCustomEntry` 通道**：直接往运行中会话的 JSONL 追加会写断 parent 链
//    （C117 同族事故：旧进程用陈旧叶 id 追加，整条分支读不出来）。所以这里 `SessionManager.open`
//    之后用它的 `appendCustomEntry`，由 Pi 负责链与落盘。
// 2. **只补缺的**：父会话里已经有这条边（任一代表）就跳过 —— 重复的边会让前端挂两次。
// 3. **失败不阻断启动**：读到一个坏文件就跳过它（记 warn），不因为一条会话放弃整批。
//
// ## 读什么来推
//
// 子会话的第 1 轮 origin。**这正是 `scanSessionFile()` 已经在算的 `parentSessionId`**
// （取首条 user 消息之前那条 agent origin，且非回执）—— 同一份判据，不另写一个。
//
// ## 为什么这不违反「边 = 授权」（reviewer 第 5 轮 P1-1 裁决：一次性豁免）
//
// 组装行时拒绝"扫全库找谁认我当父"，是因为**运行时**任何会话都可能被派的活挂上别人的树。
// 回填不一样：它读的是子会话自己的第 1 轮 origin，而 `initiatorSessionId` **只能由派活工具写** ——
// `parseOriginInput()` 把它列进 `ORIGIN_INPUT_FORBIDDEN`（`src/turn-origin.ts:177`），
// 从 HTTP 传进来会被 **400 拒**（同文件 `:196-203`）。用户无法伪造这个字段，所以：
//
//   · 运行时：边必须由父会话**显式登记**（否则谁都能挂到别人树下）；
//   · 回填：读系统事实（工具自己写下的第 1 轮 origin）反推历史边，**只此一次**、写完就标记。
//
// 这条豁免只给回填，不给任何运行时路径。
import { readdir, readFile, mkdir, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { resolveHome } from "./home.ts";
import { log } from "./logging.ts";
import { findSessionFile } from "./agent-host.ts";
import { scanProject, clearSessionScanCache } from "./session-rows.ts";
import { appendChildLink, childLinksFromBranch } from "./child-link.ts";

/** 迁移标记文件（家目录下，运行数据；不进版本控制）。 */
export function childLinkMarkerPath(home = resolveHome()): string {
  return join(home, "state", "child-links-backfill.json");
}

type Marker = { schemaVersion: 1; completedAt: string; linked: number; scanned: number };

async function readMarker(path: string): Promise<Marker | undefined> {
  const text = await readFile(path, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    const parsed = JSON.parse(text) as Partial<Marker>;
    if (parsed.schemaVersion !== 1 || typeof parsed.completedAt !== "string") return undefined;
    return { schemaVersion: 1, completedAt: parsed.completedAt, linked: Number(parsed.linked ?? 0), scanned: Number(parsed.scanned ?? 0) };
  } catch {
    return undefined;   // 坏标记 = 没做过（重跑一次是幂等的，不会重复写边）
  }
}

/** 家目录里所有 `agents/<aid>/projects/<pid>` 组合。 */
async function agentProjects(home: string): Promise<Array<{ agentId: string; projectId: string }>> {
  const out: Array<{ agentId: string; projectId: string }> = [];
  const agents = await readdir(join(home, "agents"), { withFileTypes: true }).catch(() => []);
  for (const agent of agents) {
    if (!agent.isDirectory()) continue;
    const projectsRoot = join(home, "agents", agent.name, "projects");
    const projects = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
    for (const project of projects) {
      if (!project.isDirectory()) continue;
      const sessionsDir = join(projectsRoot, project.name, "sessions");
      const info = await stat(sessionsDir).catch(() => undefined);
      if (info?.isDirectory() !== true) continue;
      out.push({ agentId: agent.name, projectId: project.name });
    }
  }
  return out;
}

export type BackfillResult = {
  /** 标记已在（之前跑过）→ 什么都没做。 */
  skipped: boolean;
  scanned: number;
  linked: number;
  failed: number;
  /** 这一趟花了多久（启动日志用它，也是"家目录变大后要不要分批"的依据）。 */
  elapsedMs: number;
};

/**
 * 跑一次迁移。**幂等**：标记存在就直接返回；已经补过的边不会被重复写（第二次进入同一条父会话时判重）。
 *
 * ## 调用方式：后台跑，不阻塞启动（reviewer 第 5 轮 P2-3）
 *
 * 实测：228 个会话全量扫描约 **+3.4s** 启动时间。用户家目录只会越来越大，所以：
 * - `main.ts` 里**不 await**（`void` 挂掉，失败只 warn）—— 补边是加速器，不是启动前提；
 * - 返回值带 `elapsedMs`，启动日志打一行耗时，便于以后判断"是不是又慢了"。
 *
 * @param options.force 忽略标记重跑（排障用；仍然不会重复写边）。
 *   **别在有人跑回合时用**：每条边都是一次 `SessionManager.open` + append，对正在写的会话
 *   并发打开是没验证过的形态（Pi 的落盘是 append，理论上安全，但没有实测背书）。
 *   要重跑就在没人用的时候跑，或者只对具体会话手工补。
 */
export async function backfillChildLinksOnce(options: { force?: boolean; home?: string } = {}): Promise<BackfillResult> {
  const startedAt = Date.now();
  const home = options.home ?? resolveHome();
  const markerPath = childLinkMarkerPath(home);
  if (options.force !== true) {
    const done = await readMarker(markerPath);
    if (done !== undefined) return { skipped: true, scanned: done.scanned, linked: done.linked, failed: 0, elapsedMs: 0 };
  }

  // 1) 扫出所有会话的父指针（scanProject 走的就是列表那份扫描，缓存按指纹失效）
  clearSessionScanCache();
  const projects = await agentProjects(home);
  const children: Array<{ sessionId: string; agentId: string; projectId: string; parentSessionId: string }> = [];
  const owners = new Map<string, { agentId: string; projectId: string }>();
  let scanned = 0;
  for (const { agentId, projectId } of projects) {
    const sessions = await scanProject(agentId, projectId).catch((error: unknown) => {
      void log.warn("child-link", "backfillChildLinksOnce", "扫描项目失败（跳过）", {
        details: { agentId, projectId, message: error instanceof Error ? error.message : String(error) },
      });
      return [];
    });
    for (const session of sessions) {
      scanned += 1;
      owners.set(session.sessionId, { agentId, projectId });
      if (session.parentSessionId !== undefined) {
        children.push({ sessionId: session.sessionId, agentId, projectId, parentSessionId: session.parentSessionId });
      }
    }
  }

  // 2) 逐条补到父会话（父可能属于任何 Agent；owner 索引就是上面那遍扫描的结果）
  let linked = 0;
  let failed = 0;
  const parentsOpened = new Map<string, { manager: ReturnType<typeof SessionManager.open>; existing: Set<string> }>();
  for (const child of children) {
    const owner = owners.get(child.parentSessionId);
    if (owner === undefined) continue;          // 父已不存在：没有可以写的地方，跳过（不编一条孤儿边）
    const existingKey = `${owner.agentId}\u0000${child.parentSessionId}`;
    try {
      let opened = parentsOpened.get(existingKey);
      if (opened === undefined) {
        const found = await findSessionFile(owner.agentId, child.parentSessionId);
        if (found === undefined) continue;
        const manager = SessionManager.open(found.path, found.dir, await cwdOf(found.path));
        const existing = new Set(
          childLinksFromBranch(manager.getBranch() as ReadonlyArray<{ type?: unknown; customType?: unknown; data?: unknown }>)
            .map((link) => `${link.agentId}\u0000${link.sessionId}`),
        );
        opened = { manager, existing };
        parentsOpened.set(existingKey, opened);
      }
      const key = `${child.agentId}\u0000${child.sessionId}`;
      if (opened.existing.has(key)) continue;   // 已有这条边（任一代）→ 不重复写
      appendChildLink(opened.manager, {
        sessionId: child.sessionId,
        agentId: child.agentId,
        projectId: child.projectId,
        origin: "backfill",
      });
      opened.existing.add(key);
      linked += 1;
    } catch (error) {
      failed += 1;
      void log.warn("child-link", "backfillChildLinksOnce", "补一条边失败（跳过）", {
        details: {
          parent: child.parentSessionId, child: child.sessionId,
          message: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }

  // 3) 写标记（失败只 warn：下次重跑是幂等的）
  const marker: Marker = { schemaVersion: 1, completedAt: new Date().toISOString(), linked, scanned };
  await mkdir(dirname(markerPath), { recursive: true, mode: 0o700 }).catch(() => undefined);
  await writeFile(markerPath, JSON.stringify(marker, null, 2) + "\n", { encoding: "utf8", mode: 0o600 })
    .catch((error: unknown) => {
      void log.warn("child-link", "backfillChildLinksOnce", "写迁移标记失败（下次会重跑，幂等）", {
        details: { path: markerPath, message: error instanceof Error ? error.message : String(error) },
      });
    });
  const elapsedMs = Date.now() - startedAt;
  void log.info("child-link", "backfillChildLinksOnce", "子边回填完成", { details: { scanned, linked, failed, elapsedMs } });
  return { skipped: false, scanned, linked, failed, elapsedMs };
}

/** 打开会话需要 cwd（`SessionManager.open(path, dir, cwd)`）；读头的 `cwd`，读不到就家目录。 */
async function cwdOf(path: string): Promise<string> {
  const text = await readFile(path, "utf8").catch(() => undefined);
  const first = text?.split("\n")[0];
  if (first === undefined) return resolveHome();
  try {
    const header = JSON.parse(first) as { cwd?: unknown };
    return typeof header.cwd === "string" && header.cwd.trim() !== "" ? header.cwd : resolveHome();
  } catch {
    return resolveHome();
  }
}

/** 测试与排障用：删掉标记（让下一次启动重新跑）。 */
export async function clearChildLinkMarker(home = resolveHome()): Promise<void> {
  const { rm } = await import("node:fs/promises");
  await rm(childLinkMarkerPath(home), { force: true });
}
