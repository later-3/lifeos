#!/usr/bin/env node
// 开发实例家目录的数据种子与收尾（Task 0001 · 2026-12-05）。
//
// ## 为什么需要
//
// 1. 既有界面契约（`ui-contract.mjs` / `new-session-draft.mjs` 等）读**真实会话数据**
//    （硬编码 agent `lifeosagent`）。开发实例的独立家目录（`~/.lifeos-dev/<task>`）是全新的，
//    没有这些数据 → 契约测试跑不了。
// 2. "发送消息"类用例需要真的跑一轮模型；独立家目录装出来没有 `config/models.json`
//    （含密钥，永不进 Git）→ 模型调用失败 → 一批依赖"有回复"的断言级联空跑。
// 3. 收尾（development-harness §7.1c）：实例用完要删独立数据目录，防累积。
//
// 本工具把主家目录的指定资产复制到独立家目录（同一台机器，不出本机），或收尾删除。
// 目标必须是 `~/.lifeos-dev/<task>` 形态，写真实家目录会被防呆拒绝。
//
// ## 用法
//
//   LIFEOS_HOME=~/.lifeos-dev/0001 node scripts/seed-dev-home.mjs lifeosagent   # 种会话数据
//   LIFEOS_HOME=~/.lifeos-dev/0001 node scripts/seed-dev-home.mjs --models      # 种模型配置
//   LIFEOS_HOME=~/.lifeos-dev/0001 node scripts/seed-dev-home.mjs --clean       # 收尾：删独立家目录
//
// 种完**重启后端**（会话索引启动时扫描一次）；--clean 在停进程之后做。
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const home = resolve(process.env.LIFEOS_HOME ?? "");
const real = resolve(join(homedir(), ".lifeos"));
if (home === "" || home === "/") throw new Error("需要 LIFEOS_HOME（开发实例家目录）");
if (home === real || home.startsWith(real + "/")) {
  throw new Error("LIFEOS_HOME 指向真实家目录——拒绝（development-harness §7.1：不得指向真家目录）");
}

// --clean：收尾（§7.1c 第 3 步）——删独立家目录。防呆同上：只认 ~/.lifeos-dev 形态。
if (process.argv.includes("--clean")) {
  if (!home.includes(".lifeos-dev")) throw new Error(`--clean 只认 ~/.lifeos-dev/<task> 形态，拒绝：${home}`);
  if (!existsSync(home)) { console.log("已不存在，无需清理"); process.exit(0); }
  rmSync(home, { recursive: true, force: true });
  console.log(`已删除 ${home}`);
  process.exit(0);
}

if (!existsSync(home)) throw new Error(`LIFEOS_HOME 不存在：${home}（先跑 src/install.ts）`);

if (process.argv.includes("--models")) {
  for (const name of ["models.json", "settings.json", "auth.json"]) {
    const src = join(real, "config", name);
    if (!existsSync(src)) continue;
    copyFileSync(src, join(home, "config", name));
    console.log(`${name} → ${join(home, "config", name)}`);
  }
  console.log("完成。记得重启后端（config 启动时读取）。");
  process.exit(0);
}

const ids = process.argv.slice(2);
if (ids.length === 0) throw new Error("用法：node scripts/seed-dev-home.mjs <agentId> [...] | --models | --clean");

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
