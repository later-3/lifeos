// 用我们的 profile 显式包裹 Chromium，看还缺什么
import { execFileSync } from "node:child_process";
import { buildSandboxProfile } from "../src/sandbox/profile.ts";
import { writeFileSync } from "node:fs";

const home = "/Users/xulater/.lifeos";
const cwd = import.meta.dirname + "/..";
const profile = buildSandboxProfile({
  subject: { kind: "agent", agentId: "coder" },
  cwd, network: "deny", lifeosHome: home, osHome: "/Users/xulater",
});
const sbFile = (process.env.TMPDIR ?? "/tmp") + "/lifeos-chromium-profile.sb";
writeFileSync(sbFile, profile);
console.log("profile lines:", profile.split("\n").length, "->", sbFile);

const FULL = "/Users/xulater/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";

try {
  const out = execFileSync("/usr/bin/sandbox-exec", ["-f", sbFile, FULL,
    "--no-sandbox", "--headless", "--disable-gpu",
    `--user-data-dir=/tmp/chrome-in-sandbox-${Date.now()}`,
    "--dump-dom", "data:text/html,x"], { encoding: "utf8", timeout: 20000, stdio: ["ignore", "pipe", "pipe"] });
  console.log("OK:", out.slice(0, 200));
} catch (e) {
  console.log("FAIL status=", e.status, "signal=", e.signal);
  const err = String(e.stderr ?? "").split("\n").slice(0, 6).join("\n");
  console.log("stderr:", err);
}
