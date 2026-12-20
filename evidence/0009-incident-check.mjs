// 事故核查（P4）：runner 丢 --home 后落到哪个家目录、43130 上是谁
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

const pidOf = (port) => {
  try {
    const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" });
    const pid = Number.parseInt(out.trim().split("\n")[0] ?? "", 10);
    return Number.isInteger(pid) ? pid : undefined;
  } catch { return undefined; }
};
const cwdOf = (pid) => {
  try {
    const out = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8" });
    const line = out.split("\n").find((l) => l.startsWith("n/"));
    return line?.slice(1);
  } catch { return undefined; }
};

const pid = pidOf(43130);
console.log("43130 pid:", pid, "cwd:", pid ? cwdOf(pid) : "-");

// 进程的 LIFEOS_HOME：ps E 环境在 macOS 上拿不到（ps -E 仅 Linux）——用 lsof 打开的文件间接判断：
// 若它持有 /Users/xulater/.lifeos/state 下的 sqlite/文件句柄 → 在用真家目录。
try {
  const out = execFileSync("lsof", ["-p", String(pid)], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const lifeosFiles = out.split("\n").filter((l) => l.includes("/.lifeos/")).slice(0, 6);
  console.log("该进程打开的 .lifeos 文件（前 6）:");
  for (const l of lifeosFiles) console.log(" ", l.trim().slice(0, 160));
} catch (e) { console.log("lsof 全量失败:", String(e).slice(0, 120)); }

const real = "/Users/xulater/.lifeos/state/instance-restart-latest.json";
console.log("真家目录 latest.json 存在:", existsSync(real));
if (existsSync(real)) console.log(readFileSync(real, "utf8").slice(0, 500));
const realJsonl = "/Users/xulater/.lifeos/state/instance-restarts.jsonl";
if (existsSync(realJsonl)) {
  console.log("--- 真家目录 jsonl 尾部 ---");
  console.log(readFileSync(realJsonl, "utf8").trim().split("\n").slice(-6).join("\n"));
} else {
  console.log("真家目录无 instance-restarts.jsonl");
}
