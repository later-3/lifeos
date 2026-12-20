// Task 0083 探针：
// A) 新 profile 的 seatbelt 语法编译检查（apply 会因嵌套被拒，但编译错误与 apply 拒绝的错误消息可区分）
// B) 当前会话沙箱下 unix socket listen 的前态（预期 EPERM——宿主还没跑到本修复）
// C) 文档 §1 P4 同款：显式 executablePath 启动的前态（预期 ProcessSingleton bind 失败）
import { execFileSync, spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSandboxProfile } from "../src/sandbox/profile.ts";

const repo = process.cwd();
const profile = buildSandboxProfile({
  subject: { kind: "agent", agentId: "coder" },
  cwd: repo, network: "deny",
  lifeosHome: "/Users/xulater/.lifeos", osHome: "/Users/xulater",
});
const hasUnix = (s) => profile.includes(s);
console.log("A1 unix-bind 规则:", profile.includes(String.raw`(allow network-bind (local unix-socket (subpath`));
console.log("A1 unix-inbound 规则:", profile.includes(String.raw`(allow network-inbound (local unix-socket (subpath`));
console.log("A1 unix-outbound 规则:", profile.includes(String.raw`(allow network-outbound (remote unix-socket (subpath`));
console.log("A2 无 network*（deny 网络）:", !profile.includes("(allow network*)"));

const dir = mkdtempSync(join(tmpdir(), "0083-probe-"));
const sb = join(dir, "profile.sb");
writeFileSync(sb, profile);

// 语法编译检查：嵌套 apply 必被拒（Operation not permitted）；
// 若报的是 parse/unbound variable 类错误 → 语法有问题。
const apply = spawnSync("/usr/bin/sandbox-exec", ["-f", sb, "/bin/echo", "x"], { encoding: "utf8", timeout: 10000 });
const err = (apply.stderr ?? "").trim();
const syntaxBad = /unbound variable|parse error|could not/i.test(err);
console.log("A3 语法编译检查:", syntaxBad ? `语法错误！${err.slice(0, 160)}` : `编译通过（apply 被嵌套拒：${err.slice(0, 60) || "exit " + apply.status}）`);

// B) 当前会话沙箱下 unix listen（前态）
const probe = `
const net = require("node:net");
const s = net.createServer(() => {});
s.listen(process.env.TMPDIR + "/0083-probe.sock", () => { console.log("OK"); s.close(); process.exit(0); });
s.on("error", (e) => { console.log("FAIL", e.code); process.exit(1); });
`;
const b = spawnSync(process.execPath, ["-e", probe], { encoding: "utf8", timeout: 10000 });
console.log("B 当前沙箱 unix listen:", (b.stdout ?? "").trim() || `exit=${b.status}`);

// C) P4 前态：显式 executablePath 启动
const p4 = `
const { chromium } = require("playwright-core");
(async () => {
  try {
    const browser = await chromium.launch({ headless: true, executablePath: chromium.executablePath() });
    const page = await browser.newPage();
    await page.goto("data:text/html,<b>x</b>");
    console.log("P4-OK");
    await browser.close(); process.exit(0);
  } catch (e) { console.log("P4-FAIL", String(e).slice(0, 120)); process.exit(1); }
})();
`;
const c = spawnSync(process.execPath, ["-e", p4], { encoding: "utf8", timeout: 30000, cwd: repo + "/frontend", env: { ...process.env, NODE_PATH: repo + "/frontend/node_modules" } });
console.log("C 当前沙箱 P4（executablePath）:", (c.stdout ?? "").trim() || `exit=${c.status} ${(c.stderr ?? "").slice(0, 100)}`);
