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
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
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

/**
 * 跑安装（家目录不存在/为空时）。用子进程而不是 import `src/install.ts`：
 * 本脚本是普通 `.mjs`（不带 `--experimental-strip-types`），直接 import TS 会失败；
 * 而安装的入口本来就是 `node --experimental-strip-types src/install.ts`，这里复用它。
 */
async function installInto(target) {
  console.log(`家目录不存在或为空，先安装：${target}`);
  const code = await new Promise((resolveCode, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "src/install.ts"], {
      cwd: REPO_ROOT,
      env: { ...process.env, LIFEOS_HOME: target },
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("exit", (status) => resolveCode(status ?? 1));
  });
  if (code !== 0) throw new Error(`安装失败（退出码 ${code}）：${target}`);
}

/**
 * 造一条种子会话（`--session`）。
 *
 * ## 为什么是"写 JSONL"而不是调 API
 *
 * 会话的事实源就是文件（`src/session-rows.ts` 扫描 `sessions/*.jsonl`），后端启动时扫描一次。
 * 走 API 要先起后端、起前端、等模型回复——为了"有一条带消息的会话"付整套实例的代价，
 * 且引入模型密钥依赖。直接写文件与 Pi 自己落盘的形状**同源**（`docs/session-format.md` v3）。
 *
 * ## 为什么固定 sessionId + 先删同名文件
 *
 * 脚本要可重复执行：跑两次不能变成两条会话（列表里两个"种子会话"，缓存断言会点到不同的那个）。
 * 固定 id `5eed0000-…` + 写入前删掉 `*_<id>.jsonl` → 无论跑几次都只有一条。
 */
/**
 * 从隔离家目录自己的 `config/models.json` 里挑一个模型（有就挑，没有就返回 undefined）。
 *
 * 为什么要挑：会话里的 assistant 条目只记 `provider`/`model`，而"占上下文窗口 %"由前端拿
 * `/api/models-config` 反查窗口（`SessionHistory.tsx` · `windowOf`）。用编造的模型名，
 * 那条比例永远不显示 —— `test:ui` 的"块头带 token 与占窗口比例"就会红成"产品没做"。
 * 挑**真实配置里存在的**模型，红绿才反映产品而不是夹具。
 * 模型配置含密钥、不进 git；本脚本只读它、把 id 写进种子会话，不复制任何密钥。
 */
function pickModel(target) {
  const file = join(target, "config", "models.json");
  if (!existsSync(file)) return undefined;
  let config;
  try { config = JSON.parse(readFileSync(file, "utf8")); } catch { return undefined; }
  for (const [provider, value] of Object.entries(config?.providers ?? {})) {
    for (const model of value?.models ?? []) {
      if (typeof model?.id === "string" && model.id !== "") return { provider, model: model.id };
    }
  }
  return undefined;
}

function seedSession({ target, agent, project, messageCount, at, sessions = 1 }) {
  if (!existsSync(join(target, "agents", agent, "agent.json"))) {
    throw new Error(`家目录里没有 agent「${agent}」：${join(target, "agents", agent)}（先跑 install 或检查 --agent）`);
  }
  const manifestPath = join(target, "projects", project, "project.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`家目录里没有项目「${project}」：${manifestPath}（先跑 install 或检查 --project）`);
  }
  const cwd = project === "workspace" ? target : manifestPath.replace(/\/project\.json$/, "");
  const sessionsDir = join(target, "agents", agent, "projects", project, "sessions");
  mkdirSync(sessionsDir, { recursive: true });

  const base = at === undefined ? Date.now() : Date.parse(at);
  if (!Number.isFinite(base)) throw new Error(`--at 不是合法时间：${at}`);
  const step = 60_000;   // 每条消息间隔 1 分钟：会话看起来像一次真实对话，且时间戳严格递增

  /*
   * 模型：从本家目录的 models 配置里挑（见 `pickModel`）。没有配置就用占位名 ——
   * 那时"占窗口 %"不会显示，是夹具事实（隔离家目录没有密钥），不是产品缺陷。
   */
  const model = pickModel(target);
  /*
   * `cost.total` 是后端累计 usage 的必读字段（`src/agent-host.ts` · `addUsage` 直接读 `usage.cost.total`）：
   * 少了它，会话详情接口**整条 500**（实测：`Cannot read properties of undefined (reading 'total')`）。
   * 种子用 0 成本：它没有真的花钱，也不该让本地汇总出现金额。
   */
  const COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  const texts = ["第一条", "第二条", "第三条", "第四条", "第五条", "第六条", "第七条", "第八条"];
  const written = [];

  /*
   * 多条会话（`--sessions N`）：`test:ui` 的三态点/聚合数量契约要 3 / 6 条**同一时间桶**的会话，
   * 全新家目录只有 1 条 → 那两条永远红成"产品没做"。这里按需要造：
   * 第 1 条 = `--messages` 条（默认 24，≥20），其余每条递减但仍 ≥4。
   * 时间桶相同（同一 `--at` 基准），因为那两条契约按天分桶。
   */
  for (let index = 0; index < sessions; index += 1) {
    const SESSION_ID = `5eed0000-0004-4000-8000-${String(index + 1).padStart(12, "0")}`;
    const count = index === 0 ? messageCount : Math.max(4, Math.round(messageCount * (0.75 ** index)));
    let seq = 0;
    let parentId = null;
    const lines = [];
    const idOf = () => (0x10000000 + (seq += 1)).toString(16);
    const iso = (offset) => new Date(base + offset * step).toISOString();
    const push = (entry) => {
      lines.push(JSON.stringify(entry));
      parentId = entry.id;
    };
    push({ type: "session", version: 3, id: SESSION_ID, timestamp: iso(0), cwd });
    push({ type: "session_info", id: idOf(), parentId, timestamp: iso(0), name: `种子会话 ${index + 1} · ${count} 条消息` });

    /*
     * 首轮 system 条目：真会话的第一轮一定落一条（Pi 把装配好的 prompt 存进 `sections`，
     * 后续变更只写补丁）。没有它，`test:ui` 的「请求里显示 system 分区」与「分区带归属」
     * 只能红成"产品没做"——而产品在真实会话里是能显示的。
     * 内容是**夹具占位**（写明"不是真实提示词"），不复制任何真实身份正文。
     * 键名取 `preamble` / `lifeos_interaction_harness` / `tools`：前两个归属我方、第三个属 Pi 内置
     * （映射见 `frontend/src/api/prompt-regions.ts`），正好覆盖"我方 / Pi 内置"两种归属。
     * 直接 push 而不是走 `message()`：system 不算"对话消息"，不计入 `--messages` 的条数。
     */
    push({
      type: "message", id: idOf(), parentId, timestamp: iso(0),
      message: {
        role: "system", content: "", timestamp: base,
        sections: {
          preamble: "# 种子身份区（测试夹具：这是占位正文，不是真实身份）",
          lifeos_interaction_harness: "## 种子交互 harness 区（测试夹具：占位正文）",
          tools: "- read: 读取文件（种子工具清单占位）",
        },
      },
    });

    /*
     * 消息序列：每轮 user → assistant（toolCall）→ toolResult → assistant（文本）。
     * 为什么至少带一条 toolResult：`test:mobile` 与 `test:ui` 里有按角色分支的渲染
     *（工具块折叠、turn 分组），只有 user/assistant 的会话测不到那些路径。
     */
    let writtenCount = 0;
    let turn = 0;
    const message = (role, content, extra, atOffset) => {
      push({
        type: "message", id: idOf(), parentId, timestamp: iso(atOffset),
        message: { role, content, ...extra, timestamp: base + atOffset * step },
      });
      writtenCount += 1;
    };
    while (writtenCount < count) {
      const text = texts[turn % texts.length];
      /*
       * 文案里带 `agent`（Task 0006）：同一实例里可能有**多个** Agent 的种子会话，
       * 文案完全相同会让"打开 A 时看不到 B 的正文"这类跨 Agent 断言无法判（针两头都出现）。
       * 这是夹具层面的区分，不改变消息结构。
       */
      message("user", [{ type: "text", text: `种子消息 ${writtenCount + 1}（${agent}）：${text}段用于撑起会话列表与消息区` }], {}, writtenCount);
      if (writtenCount >= count) break;
      const callId = `seed-call-${turn}`;
      message("assistant", [{ type: "toolCall", id: callId, name: "bash", arguments: { command: "echo seed" } }],
        {
          api: model?.provider ?? "seed", provider: model?.provider ?? "seed", model: model?.model ?? "seed",
          stopReason: "toolUse", usage: { input: 9000, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 9040, cost: COST },
        }, writtenCount);
      if (writtenCount >= count) break;
      message("toolResult", [{ type: "text", text: "seed ok" }],
        { toolCallId: callId, toolName: "bash", isError: false }, writtenCount);
      if (writtenCount >= count) break;
      message("assistant", [{ type: "text", text: `收到（种子回复 ${turn + 1}）` }],
        {
          api: model?.provider ?? "seed", provider: model?.provider ?? "seed", model: model?.model ?? "seed",
          stopReason: "stop", usage: { input: 9300 + turn * 120, output: 60, cacheRead: 0, cacheWrite: 0, totalTokens: 9360 + turn * 120, cost: COST },
        }, writtenCount);
      turn += 1;
    }

    // 同名文件先删：重复执行只能剩一条，不能出现两条同 id 的会话（见函数头注释）。
    for (const name of readdirSync(sessionsDir)) {
      if (name.endsWith(`_${SESSION_ID}.jsonl`)) rmSync(join(sessionsDir, name), { force: true });
    }
    const stamp = new Date(base + index * 1000).toISOString().replace(/[:.]/g, "-");
    const file = join(sessionsDir, `${stamp}_${SESSION_ID}.jsonl`);
    writeFileSync(file, lines.join("\n") + "\n", { encoding: "utf8", mode: 0o600 });

    const counts = { user: 0, assistant: 0, toolResult: 0 };
    for (const line of lines) {
      const entry = JSON.parse(line);
      if (entry.type !== "message") continue;
      counts[entry.message.role] = (counts[entry.message.role] ?? 0) + 1;
    }
    written.push({ file, id: SESSION_ID, count: writtenCount, counts });
  }

  console.log(`种子会话已写入：${written.map((item) => item.file).join("\n  ")}`);
  console.log(`LIFEOS_HOME=${target}`);
  for (const item of written) {
    console.log(`agent=${agent} project=${project} session=${item.id} messages=${item.count} `
      + `(user ${item.counts.user} / assistant ${item.counts.assistant} / toolResult ${item.counts.toolResult})`);
  }
  console.log("重启后端后可见（会话索引在启动时扫描）。");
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
  seedSession({ target: home, agent, project, messageCount, at: flagOf("at"), sessions });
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
