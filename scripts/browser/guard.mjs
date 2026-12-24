#!/usr/bin/env node
/**
 * browser guard（P7d）：只允许 `http://127.0.0.1:<--port>/…`，拒绝用户实例与 file://，
 * 通过后 spawn agent-browser，并自动带上安全组合（allowed-domains + action-policy + content-boundaries + max-output）。
 *
 * 用法：node scripts/browser/guard.mjs --port <n> open http://127.0.0.1:<n>/g/<code>
 *       node scripts/browser/guard.mjs --port <n> snapshot -i
 * 退出码：2 = 被守卫拒绝/参数非法；其他 = agent-browser 自身的退出码。
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homeTmpDir } from "../home-tmp-core.mjs";

const argv = process.argv.slice(2);
const portIndex = argv.indexOf("--port");
const port = Number(portIndex === -1 ? NaN : argv[portIndex + 1]);
const forwarded = argv.filter((_, index) => index !== portIndex && index !== portIndex + 1);

function deny(reason) {
  console.error(`拒绝：${reason}`);
  process.exit(2);
}

if (!Number.isInteger(port) || port < 1 || port > 65535) deny("必须给 --port <1..65535>（只允许该端口的 127.0.0.1）");
if (port === 43120 || port === 5173) deny(`端口 ${port} 是用户实例保留端口，不允许`);

// 只检查“像 URL 的参数”；file://、非 loopback、其他端口都在这里挡。
for (const arg of forwarded) {
  if (!/^(http|https|file):/.test(arg)) continue;
  let url;
  try { url = new URL(arg); } catch { deny(`URL 无法解析：${arg}`); }
  if (url.protocol === "file:") deny("file:// 不允许");
  if (url.protocol !== "http:") deny(`只允许 http://，收到 ${url.protocol}`);
  if (url.hostname !== "127.0.0.1" || Number(url.port) !== port) deny(`只允许 http://127.0.0.1:${port}/，收到 ${arg}`);
}

const tmpRoot = homeTmpDir("browser-guard");
mkdirSync(tmpRoot, { recursive: true });
const policyDir = mkdtempSync(join(tmpRoot, "lifeos-browser-guard-"));
const policyPath = join(policyDir, "policy.json");
writeFileSync(policyPath, JSON.stringify({
  default: "deny",
  allow: ["navigate", "snapshot", "click", "fill", "press", "screenshot", "console", "wait"],
}));

const bin = resolve(import.meta.dirname, "../../node_modules/.bin/agent-browser");
const result = spawnSync(bin, [
  "--session", `guard-${port}`,
  "--allowed-domains", "127.0.0.1",
  "--action-policy", policyPath,
  "--content-boundaries",
  "--max-output", "20000",
  ...forwarded,
], { stdio: "inherit", env: process.env });
process.exit(result.status ?? 1);
