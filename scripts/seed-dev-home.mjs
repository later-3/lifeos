#!/usr/bin/env node
// 开发实例家目录的数据种子与收尾（Task 0001 · 2026-12-05；Task 0004 增补 `--session`）。
//
// ## 为什么需要
//
// 1. 既有界面契约（`ui-contract.mjs` / `new-session-draft.mjs` 等）读**真实会话数据**
//    （硬编码 agent `lifeosagent`）。开发实例的独立家目录（`~/.lifeos-dev/<task>`）是全新的，
//    没有这些数据 → 契约测试跑不了。
// 2. "发送消息"类用例需要真的跑一轮模型；独立家目录装出来没有 `config/models.json`
//    （含密钥，永不进 Git）→ 模型调用失败 → 一批依赖"有回复"的断言级联空跑。
// 3. **`--session`（Task 0004）**：全新家目录里没有"带消息的会话"，于是 `test:mobile` 的会话缓存段
//    与 `test:ui` 的会话类用例只能空跑或跳过。这一档在隔离家目录里**造**一条 ≥20 条消息的会话，
//    不复制用户真实会话（复制来的数据会随用户使用漂移，且把用户正文带进测试环境）。
// 4. 收尾（development-harness §7.1c）：实例用完要删独立数据目录，防累积。
//
// 本工具把主家目录的指定资产复制到独立家目录（同一台机器，不出本机），或收尾删除。
// 目标必须是 `~/.lifeos-dev/<task>` 形态，写真实家目录会被防呆拒绝。
//
// ## 用法
//
//   # 造一条种子会话（默认 24 条消息；家目录不存在会先跑 install）
//   LIFEOS_HOME=~/.lifeos-dev/0004 node scripts/seed-dev-home.mjs --session
//   node scripts/seed-dev-home.mjs --session --home ~/.lifeos-dev/0004 --messages 30 --sessions 6
//     （--sessions：多造几条同一天的会话，给 test:ui 的三态点/聚合数量契约用；第 1 条 ≥20 条消息）
//   node scripts/seed-dev-home.mjs --session --home <dir> --agent lifeosagent --project workspace
//
//   LIFEOS_HOME=~/.lifeos-dev/0001 node scripts/seed-dev-home.mjs lifeosagent   # 种会话数据
//   LIFEOS_HOME=~/.lifeos-dev/0001 node scripts/seed-dev-home.mjs --models      # 种模型配置
//   LIFEOS_HOME=~/.lifeos-dev/0001 node scripts/seed-dev-home.mjs --clean       # 收尾：删独立家目录
//
// 种完**重启后端**（会话索引启动时扫描一次）；--clean 在停进程之后做。
//
// ## Task 0014（2026-12-13）：实现抽到 `scripts/seed-home-core.mjs`
//
// 本文件保留 CLI 职责（参数解析、防呆、--clean、复制主家目录资产）；
// `installInto` / `seedSessions` 移入 core，由 `frontend/test/seed-home.mjs`（UI 契约的
// 隔离家目录）共用同一份实现——同一件事只有一处源头。
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { installInto, seedSessions } from "./seed-home-core.mjs";

const argv = process.argv.slice(2);
const flagOf = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
};

const envHomeRaw = process.env.LIFEOS_HOME?.trim();
const envHome = envHomeRaw === "" ? undefined : envHomeRaw;
const homeArg = flagOf("home")?.trim();
if (homeArg !== undefined && envHome !== undefined && homeArg !== "" && resolve(homeArg) !== resolve(envHome)) {
  throw new Error(`--home 与 LIFEOS_HOME 指向不同目录，不猜用哪个：${homeArg} vs ${envHome}`);
}
const rawHome = homeArg ?? envHome ?? "";
const home = resolve(rawHome === "" ? "." : rawHome);
const real = resolve(join(homedir(), ".lifeos"));
if (rawHome === "") throw new Error("需要 LIFEOS_HOME 或 --home（开发实例家目录）");
if (home === real || home.startsWith(real + "/")) {
  throw new Error("LIFEOS_HOME 指向真实家目录——拒绝（development-harness §7.1：不得指向真家目录）");
}

// --clean：收尾（§7.1c 第 3 步）——删独立家目录。防呆同上：只认 ~/.lifeos-dev 形态。
if (argv.includes("--clean")) {
  if (!home.includes(".lifeos-dev")) throw new Error(`--clean 只认 ~/.lifeos-dev/<task> 形态，拒绝：${home}`);
  if (!existsSync(home)) { console.log("已不存在，无需清理"); process.exit(0); }
  rmSync(home, { recursive: true, force: true });
  console.log(`已删除 ${home}`);
  process.exit(0);
}

if (argv.includes("--session")) {
  const agent = flagOf("agent") ?? "lifeosagent";
  const project = flagOf("project") ?? "workspace";
  const messagesRaw = Number(flagOf("messages") ?? 24);
  if (!Number.isFinite(messagesRaw) || messagesRaw < 4) throw new Error(`--messages 要 ≥4，实际：${flagOf("messages")}`);
  const messageCount = Math.floor(messagesRaw);
  const sessionsRaw = Number(flagOf("sessions") ?? 1);
  if (!Number.isFinite(sessionsRaw) || sessionsRaw < 1 || sessionsRaw > 20) throw new Error(`--sessions 要在 1..20，实际：${flagOf("sessions")}`);
  const sessions = Math.floor(sessionsRaw);
  const emptyHome = !existsSync(home) || readdirSync(home).length === 0;
  if (emptyHome) await installInto(home);
  seedSessions({ target: home, agent, project, messageCount, at: flagOf("at"), sessions });
  process.exit(0);
}

if (!existsSync(home)) throw new Error(`LIFEOS_HOME 不存在：${home}（先跑 src/install.ts）`);

if (argv.includes("--models")) {
  for (const name of ["models.json", "settings.json", "auth.json"]) {
    const src = join(real, "config", name);
    if (!existsSync(src)) continue;
    copyFileSync(src, join(home, "config", name));
    console.log(`${name} → ${join(home, "config", name)}`);
  }
  console.log("完成。记得重启后端（config 启动时读取）。");
  process.exit(0);
}

const ids = argv.filter((arg) => !arg.startsWith("--") && arg !== homeArg);
if (ids.length === 0) throw new Error("用法：node scripts/seed-dev-home.mjs <agentId> [...] | --models | --session | --clean");

for (const id of ids) {
  const src = join(real, "agents", id);
  if (!existsSync(src)) {
    console.warn(`跳过 ${id}：主家目录里没有这个 agent`);
    continue;
  }
  const destRoot = join(home, "agents", id);
  mkdirSync(destRoot, { recursive: true });
  cpSync(join(src, "agent.json"), join(destRoot, "agent.json"));
  const sessionsSrc = join(src, "projects", "workspace", "sessions");
  const sessionsDest = join(destRoot, "projects", "workspace", "sessions");
  if (existsSync(sessionsSrc)) {
    mkdirSync(sessionsDest, { recursive: true });
    cpSync(sessionsSrc, sessionsDest, { recursive: true });
    console.log(`${id}: agent.json + sessions → ${sessionsDest}`);
  } else {
    console.log(`${id}: agent.json（主家目录没有 workspace 会话）`);
  }
}
console.log("完成。记得重启后端（会话索引在启动时扫描）。");
