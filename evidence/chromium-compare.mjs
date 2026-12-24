// 试完整版 Chromium（chromium-1234，非 headless shell）
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const FULL_CHROME = "/Users/xulater/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
const HEADLESS_SHELL = "/Users/xulater/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell";

async function probe(name, bin, args) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", d => out += d);
    child.stderr.on("data", d => err += d);
    const timer = setTimeout(() => { child.kill("SIGKILL"); resolve({ name, code: "timeout" }); }, 15000);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ name, code, signal, outHead: out.slice(0, 200), errHead: err.slice(0, 300) });
    });
  });
}

const results = [];
results.push(await probe("headless-shell", HEADLESS_SHELL, ["--no-sandbox", "--headless", "--disable-gpu", "--dump-dom", "data:text/html,x"]));
// chrome profile 是临时 scratch：mkdtemp 落 tmpdir()，probe 跑完删
const profileDir = mkdtempSync(join(tmpdir(), "lifeos-chrome-test-"));
try {
  results.push(await probe("full-chromium+no-crashpad", FULL_CHROME, ["--no-sandbox", "--headless", "--disable-gpu", "--disable-crashpad", "--disable-breakpad", `--user-data-dir=${profileDir}`, "--dump-dom", "data:text/html,x"]));
} finally {
  rmSync(profileDir, { recursive: true, force: true });
}

let report = "";
for (const r of results) {
  report += `\n### ${r.name}\nexit=${r.code} signal=${r.signal ?? ""}\n`;
  if (r.errHead) report += `stderr: ${r.errHead.split("\n").slice(0, 4).join(" | ")}\n`;
  if (r.outHead) report += `stdout: ${r.outHead.replace(/\n/g, " ").slice(0, 120)}\n`;
}
writeFileSync(import.meta.dirname + "/chromium-compare.txt", report);
console.log(report);
