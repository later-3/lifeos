// 直接 spawn chromium 二进制（绕 playwright），看真实退出码与 stderr
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const CHROME = "/Users/xulater/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell";

const child = spawn(CHROME, [
  "--no-sandbox", "--headless", "--disable-gpu", "--dump-dom", "data:text/html,x",
], { stdio: ["ignore", "pipe", "pipe"] });

let out = "", err = "";
child.stdout.on("data", d => out += d);
child.stderr.on("data", d => err += d);
child.on("close", (code, signal) => {
  writeFileSync(import.meta.dirname + "/chrome-direct.out.txt", `exit=${code} signal=${signal}\n--- stdout ---\n${out}\n--- stderr ---\n${err}`);
  console.log(`exit=${code} signal=${signal}`);
  console.log("stderr 前 8 行:", err.split("\n").slice(0, 8).join("\n"));
});
