#!/usr/bin/env node
/**
 * agent-browser-fixture.mjs — P4/P5 的夹具：真 HTTP 服务 + M2b stub + 一个可被 --cdp 连的 Chromium。
 *
 * 为什么单独起进程：agent-browser 是外部 CLI，必须有一个独立进程里的服务与浏览器。
 * - 服务：复用 `test/server-harness.mjs`（真路由/真 SQLite/静态 frontend/dist），临时 HOME；
 * - stub：轮询 `GET /api/guest/sessions`，对每个新出现的会话执行 `stubPrompt`（不调真实模型）；
 * - 浏览器：用 playwright-core 的 Chromium 以 `--remote-debugging-port` headless 起。
 *
 * 输出一行 `READY base=... invite=... cdp=...`，进程保持到 SIGTERM。
 */

import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { installHome } from "../../src/home.ts";
import { startOn } from "../../test/server-harness.mjs";
import { getSession } from "../../src/agent-host.ts";
import { closeGuestDb } from "../../src/guest/db.ts";
import { homeTmpDir } from "../../home-tmp-core.mjs";

const HERE = import.meta.dirname;
const REPO_ROOT = resolve(HERE, "..", "..");
const AGENT = "lifeosagent";
const REPLY = "主人批准过的回答";
const PLAYWRIGHT_CANDIDATES = [
  process.env.PLAYWRIGHT_CORE,
  join(HERE, "../../frontend/node_modules/playwright-core/index.js"),
  join(homedir(), ".cache/codex-runtimes/codex-primary-runtime/dependencies/node/node_modules/playwright-core/index.js"),
].filter(Boolean);

function stubPrompt(state, replyText) {
  state.session.prompt = async (text) => {
    state.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
    state.session.sessionManager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: replyText }],
      timestamp: Date.now(),
      stopReason: "stop",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
      api: "stub",
      provider: "stub",
      model: "stub",
    });
  };
  Object.defineProperty(state.session, "model", { value: undefined, configurable: true });
}

async function loadPlaywright() {
  for (const candidate of PLAYWRIGHT_CANDIDATES) {
    if (!existsSync(candidate)) continue;
    const module = await import(candidate);
    return module.default ?? module;
  }
  throw new Error("找不到 playwright-core");
}

async function main() {
  // 家内 tmp（先算好：下面会把 process.env.LIFEOS_HOME 改指向临时家）
  const tmpRoot = homeTmpDir("e2e");
  mkdirSync(tmpRoot, { recursive: true });
  const home = await mkdtemp(join(tmpRoot, "lifeos-ab-"));
  await installHome(REPO_ROOT, home);
  const { server, base } = await startOn(home);
  process.env.LIFEOS_HOME = home;

  const ext = await fetch(`${base}/api/agents/${AGENT}/external`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });
  if (!ext.ok) throw new Error(`external 打开失败：HTTP ${ext.status}`);

  const inviteRes = await fetch(`${base}/api/guest/invites`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ allowed: [{ agentId: AGENT, projectId: "workspace" }], autoReply: false, note: "P4/P5 agent-browser" }),
  });
  if (!inviteRes.ok) throw new Error(`建码失败：HTTP ${inviteRes.status}`);
  const invite = await inviteRes.json();

  const playwright = await loadPlaywright();
  const executable = playwright.chromium.executablePath();
  const cdpPort = Number(process.env.AB_CDP_PORT ?? 0) || 9229;
  const userData = await mkdtemp(join(tmpRoot, "lifeos-ab-cdp-"));
  const chrome = spawn(
    executable,
    [
      "--headless=new",
      `--remote-debugging-port=${cdpPort}`,
      `--user-data-dir=${userData}`,
      "--no-first-run",
      "--no-proxy-server",
      "--disable-background-networking",
      `--window-size=1280,900`,
    ],
    { detached: true, stdio: "ignore" },
  );
  chrome.unref();

  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      const version = await fetch(`http://127.0.0.1:${cdpPort}/json/version`, { signal: AbortSignal.timeout(1000) });
      if (version.ok) break;
    } catch { /* 等 */ }
    if (Date.now() >= deadline) throw new Error("Chromium CDP 起不来");
    await sleep(200);
  }

  const stubbed = new Set();
  const watcher = setInterval(async () => {
    try {
      const listed = await fetch(`${base}/api/guest/sessions`);
      const body = await listed.json();
      for (const row of body.items ?? []) {
        if (stubbed.has(row.sessionId)) continue;
        const state = await getSession(AGENT, row.sessionId);
        if (state === undefined) continue;
        stubPrompt(state, REPLY);
        stubbed.add(row.sessionId);
      }
    } catch { /* 忽略轮询错误 */ }
  }, 150);

  console.log(`READY base=${base} invite=${invite.code} inviteId=${invite.id} cdp=${cdpPort} home=${home} exe=${executable}`);

  const stop = async () => {
    clearInterval(watcher);
    try { process.kill(chrome.pid, "SIGTERM"); } catch { /* gone */ }
    await new Promise((resolveClose) => server.close(resolveClose));
    closeGuestDb();
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

await main();
