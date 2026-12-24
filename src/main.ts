// 进程入口：只校验家目录已安装（安装是 `pnpm home:install` 的事，启动不创建、不覆盖），然后起 HTTP 服务。
import { createAdaptorServer } from "@hono/node-server";
import { attachEventSocket } from "./event-socket.ts";
import { installProxyIfConfigured } from "./http-proxy.ts";
import { pathExists, resolveHome } from "./home.ts";
import { createApp } from "./server.ts";
import { initLogs } from "./logging.ts";
import { ensureMediaDir } from "./media.ts";
import { backfillChildLinksOnce } from "./child-link-backfill.ts";
import { syncCompactionSettings } from "./compaction-settings-file.ts";
import { log } from "./logging.ts";
import { lanAddresses } from "./lan.ts";
import { ensureOwnerUser } from "./identity.ts";
import { backfillGuestGrants } from "./grants.ts";
import { backfillOwnerPrincipal } from "./guest/sessions.ts";
import { startScheduleRunner } from "./schedule-runner.ts";
import { readSandboxConfig } from "./sandbox/wrap.ts";
import { backfillPublicRoomSessions, backfillRoomProjects } from "./rooms/store.ts";
import { backfillProjectOwner } from "./migrations/project-owner.ts";
import { identityMigrationPending } from "./migrations/users-id.ts";
import { migrateUserMemory } from "./migrations/user-memory.ts";

const portArg = process.argv.find((arg) => arg.startsWith("--port="));
const port = portArg === undefined ? 43120 : Number(portArg.slice("--port=".length));

// 先装代理感知：必须在任何出站请求之前（pi-ai 的 openai SDK 用 globalThis.fetch）。
// 没有代理变量时这一步什么都不做。原因见 src/http-proxy.ts 顶部。
const proxySetup = await installProxyIfConfigured();

const home = resolveHome();
if (!await pathExists(home)) {
  console.error(`家目录不存在：${home}`);
  console.error("请先运行：pnpm home:install");
  process.exit(1);
}
await initLogs();
await ensureMediaDir(home);   // 媒体库目录与说明文件（协议 §5.2）；已存在不覆盖
// 身份地基（D1）：没有 owner 就建一个。**不强制登录**（`config/auth.json` 缺省 requireLogin=false）。
// 失败只 warn：这不该挡住启动 —— 身份闸门在没有 owner 时仍能工作（本机 = anonymous-local）。
try {
  ensureOwnerUser();
} catch (error) {
  void log.warn("main", "startup", "owner 用户自检失败（不影响启动）", {
    details: { message: error instanceof Error ? error.message : String(error) },
  });
}
// 会话归属回填（M2 补齐）：D2 之前写的 `guest_sessions` 行没有 owner_principal，
// 读侧以它为准 → 那些会话"列表可见、详情 404"。只补 NULL，已有值不动（幂等）。
try {
  const ownerBackfill = backfillOwnerPrincipal();
  if (ownerBackfill.rows > 0) console.log(`会话归属回填：补 ${ownerBackfill.rows} 行 owner_principal`);
} catch (error) {
  void log.warn("main", "startup", "会话归属回填失败（不影响启动）", {
    details: { message: error instanceof Error ? error.message : String(error) },
  });
}
// 房间项目 + 公屏登记回填（R3-P2 · Task 0050，设计 §12.3 / §6.1）：
//   ① 存量房补 project_id（= 该房第一个 agent 成员的 defaultProjectId，取不到写 workspace）；
//   ② 从 room_turns.session_id 补 room_sessions(kind=public) —— 否则存量公屏会话都会落进
//      「未登记 → 按 private」，房间公屏列表与未读全错。
// 两者都是幂等的（只处理缺的），重复启动自然 0 行。
// 项目归属回填（Task 0010）：给存量 project.json 补 owner（幂等；缺省规则在 ownerOf，这里只落盘）。
try {
  const ownerBackfill = await backfillProjectOwner();
  if (ownerBackfill.updated > 0) console.log(`项目归属回填：补 ${ownerBackfill.updated} 个 project.json 的 owner（已有一致 ${ownerBackfill.kept}）`);
} catch (error) {
  void log.warn("main", "startup", "项目归属回填失败（不影响启动；ownerOf 读侧缺省仍在）", {
    details: { message: error instanceof Error ? error.message : String(error) },
  });
}
try {
  const roomsBackfill = await backfillRoomProjects();
  if (roomsBackfill.updated > 0) console.log(`房间项目回填：补 ${roomsBackfill.updated} 个房间的 project_id`);
  const publicBackfill = backfillPublicRoomSessions();
  if (publicBackfill.inserted > 0) console.log(`房间公屏登记回填：补 ${publicBackfill.inserted} 条 kind=public`);
} catch (error) {
  void log.warn("main", "startup", "房间项目/公屏登记回填失败（不影响启动）", {
    details: { message: error instanceof Error ? error.message : String(error) },
  });
}
// 授权回填（D2 补齐）：D2 之前注册的访客没有 grants，在新逻辑下看不到任何 Agent。
// **幂等**：已有同名 grant 就跳过；重复启动不重复插入。只在真的插了东西时打日志。
try {
  const backfilled = backfillGuestGrants();
  if (backfilled.inserted > 0) {
    console.log(`授权回填：${backfilled.users} 个访客，补 ${backfilled.inserted} 条 grant`);
  }
} catch (error) {
  void log.warn("main", "startup", "授权回填失败（不影响启动）", {
    details: { message: error instanceof Error ? error.message : String(error) },
  });
}
// 身份迁移未完成检测（T2b · A2）：`users/` 下仍有非 owner 的旧目录时给一条启动 WARN。
// 纯读（不建任何目录）；未迁移时提示先 `pnpm entities:migrate --dry-run` 看清单。
try {
  const pending = await identityMigrationPending(home);
  if (pending.pending) {
    const message = `身份迁移未完成：users/ 下仍有旧用户目录（${pending.dirs.join(", ")}）——先运行 pnpm entities:migrate --dry-run 看清单，确认后 --apply`;
    console.warn(`⚠ ${message}`);
    void log.warn("main", "startup", message, { details: { dirs: pending.dirs } });
  }
} catch (error) {
  void log.warn("main", "startup", "身份迁移检测失败（不影响启动）", {
    details: { message: error instanceof Error ? error.message : String(error) },
  });
}
// 用户记忆退场（M3 · A5）：旧的 `memory/user/default/` 搬进主人实体的 `agents/<ownerId>/memory/`。
// 启动时一次、幂等（源不在即 no-op）；失败只 warn 不挡启动（原始数据保留，下次启动重试）。
// 沙箱 `memory-runtime-user` 对 agent 是 none（写 memory/** 的 data 等 EPERM）→ 只能走 server 启动路径（owner 级写权）。
try {
  const migrated = await migrateUserMemory(home);
  if (migrated.status === "migrated") {
    const c = migrated.counts;
    const message = `用户记忆迁移：memory/user/default → ${migrated.to}（搬 ${migrated.movedFiles.length} 文件、跳过 ${migrated.skipped.length} 同名生成物；traces ${c?.before?.traces ?? "n/a"}→${c?.after?.traces ?? "n/a"}，policies ${c?.before?.policies ?? "n/a"}→${c?.after?.policies ?? "n/a"}）`;
    console.log(message);
    void log.info("main", "startup", message, { details: { ...migrated } });
  } else if (migrated.status === "conflict" || migrated.status === "failed") {
    const message = `用户记忆迁移未执行（${migrated.status}）：${migrated.reason ?? ""}`;
    console.warn(`⚠ ${message}`);
    void log.warn("main", "startup", message, { details: { ...migrated } });
  }
} catch (error) {
  void log.warn("main", "startup", "用户记忆迁移失败（不影响启动；源数据保留）", {
    details: { message: error instanceof Error ? error.message : String(error) },
  });
}
/*
 * 子边回填（Task 0005 · 跨 Agent 子树）：把历史派活关系补成父会话里的 `lifeos_child_link`。
 * 一次性（写标记，跑过就跳过）；幂等；失败只 warn —— 补边是**加速器**，不是启动前提：
 * 就算它没跑成，新派活照旧写边，只是老数据在树里暂时看不见。
 */
/*
 * **不 await**（reviewer 第 5 轮 P2-3）：实测 228 个会话全量扫描 ≈ +3.4s，而用户家目录只会更大。
 * 补边是加速器、不是启动前提 —— 这一行只负责"排队去做"，失败只 warn。
 * 耗时进日志：以后"启动是不是又慢了"有据可查（todo 登记了上千会话时的分批方案）。
 */
void backfillChildLinksOnce({ home }).then((result) => {
  if (result.skipped) return;
  console.log(`子边回填：扫描 ${result.scanned} 条会话，补 ${result.linked} 条边${result.failed > 0 ? `，${result.failed} 条失败` : ""}（${result.elapsedMs}ms）`);
}).catch((error: unknown) => {
  void log.warn("main", "startup", "子边回填失败（不影响启动）", {
    details: { message: error instanceof Error ? error.message : String(error) },
  });
});
/*
 * 压缩阈值同步（Task 0041 · S2 · D4）：把 `reserveTokens = max(窗口 × 0.15, 32000)` 按模型写进
 * `config/settings.json` 的 `compaction.modelOverrides`。
 *
 * 为什么在这里做：
 *   · Pi 的 `getCompactionSettings()` 只从 settings.json 读，没有编程接口（`settings-manager.js:654`）；
 *   · `SettingsManager.create()` 在**会话创建时**读一次文件 → 这里写完后，**新建会话**拿到新阈值。
 *     （已有会话保持旧值：刻意不做热更新，避免“改配置”影响正在跑的回合。）
 *
 * 失败只 warn（不阻断启动）：models.json 缺失/坏、settings.json 坏都可能是用户正在修的状态，
 * 此时压缩回落 Pi 默认 16384（= 改动前的行为），不是新缺陷。
 */
const compactionSync = await syncCompactionSettings(home);
if (compactionSync.ok) {
  if (compactionSync.written) {
    console.log(`压缩阈值已写入 ${compactionSync.path}（${compactionSync.models} 个模型）`);
  }
} else {
  void log.warn("main", "startup", "压缩阈值未写入，回落 Pi 默认 16384", {
    details: { reason: compactionSync.reason, path: compactionSync.path },
  });
}
/*
 * 用 `createAdaptorServer` 而不是 `serve`：需要拿到 `http.Server` 才能挂 `upgrade`
 * （事件通道走 WebSocket，见 `src/event-socket.ts`；`serve()` 内部把 server 建好就直接 listen 了，
 * 没有暴露升级钩子）。
 */
/*
 * `as unknown as http.Server`：`createAdaptorServer` 的返回类型是 `Server | Http2Server | Http2SecureServer`，
 * 而默认参数（不传 `serverOptions.createServer`）实际总是 Node 的 `http.Server`。
 * 这里只用到 `listen`/`address`/`on("upgrade")`，三者签名一致；不为此引入类型分支。
 */
const server = createAdaptorServer({ fetch: createApp().fetch }) as unknown as import("node:http").Server;
attachEventSocket(server);
/*
 * 定时任务执行器（T4）：自排 60s tick；首轮含“上一个进程留下的 dispatched”对账。
 * **不 await**（与 `backfillChildLinksOnce` 同一范式）：runner 不是启动前提，挂住启动比晚一轮更糟。
 * `LIFEOS_SCHEDULE_RUNNER=off` 时它自己不启动（测试进程不去 tick 真家目录）。
 * Task 0009：`LIFEOS_WARMUP=1`（restart 工具的临时验活实例）也跳过——warm-up 绝不跑定时任务。
 */
if (process.env.LIFEOS_WARMUP === "1") {
  console.log("[warm-up] LIFEOS_WARMUP=1：跳过定时执行器（验活实例不跑定时任务）");
} else {
  startScheduleRunner();
}
// 沙箱网络状态可查（Task 0084）：默认放开（agent/owner；guest 永远只有 loopback），显式 deny 才关。
{
  const sandboxNetwork = readSandboxConfig().network;
  void log.info("sandbox", "startup", sandboxNetwork === "allow" ? "沙箱网络=放开（默认）" : "沙箱网络=关闭（config/sandbox.json 显式 deny）");
}
server.listen(port, "0.0.0.0", () => {
  const info = server.address() as { port: number };
  console.log(`Life OS 后端已启动: http://127.0.0.1:${info.port}（家目录 ${home}）`);
  /*
   * 绑 `0.0.0.0` 之后，同一局域网的手机/平板也能打开（场景一 D4：让局域网能访问就够了，
   * **不做** `--host`/`LIFEOS_HOST`/“局域网模式”/路径白名单 —— 那些是给公网用的，这里只是换一行绑定）。
   * 多打一行局域网地址，省得用户自己去 `ifconfig` 找 IP；找不到（没连 Wi-Fi / 只有回环）就跳过。
   */
  for (const address of lanAddresses()) {
    console.log(`Life OS 局域网地址: http://${address}:${info.port}/（同一 Wi-Fi 下的设备可打开）`);
  }
  if (proxySetup.installed) {
    console.log(`出站代理已按环境变量启用：${proxySetup.proxy}（NO_PROXY 命中的地址仍直连）`);
  } else {
    console.log("出站未配置代理（没有 HTTP_PROXY/HTTPS_PROXY/ALL_PROXY 环境变量）");
  }
  /*
   * Task 0013（#210）：上一次重启可能留下一张**未发出的回执**（杀进程前写的 pending）。
   * 服务已经能接请求了，这里主动唤醒 life agent 去核对并回执；
   * **不 await**（与 schedule runner 同一范式：它不是启动前提）；失败只 warn，不影响服务。
   */
  if (process.env.LIFEOS_WARMUP !== "1") {
    void import("./instance-pending-wake.ts")
      .then(({ wakePendingRestartAtStartup }) => wakePendingRestartAtStartup(home))
      .catch((error: unknown) => {
        void log.warn("main", "startup", "重启 pending 唤醒失败（不影响服务）", {
          details: { message: error instanceof Error ? error.message : String(error) },
        });
      });
  }
});
