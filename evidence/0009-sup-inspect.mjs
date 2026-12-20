// P4 supervised 轮现场核查：读 tmpB 的 jsonl/latest/log + 端口状态
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const tmpB = process.argv[2];
const port = 43140;
console.log("tmpB:", tmpB);

const pidOnPort = () => {
  try {
    const out = execFileSync("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"], { encoding: "utf8" });
    return out.trim().split("\n")[0];
  } catch { return undefined; }
};
console.log("43140 listener pid:", pidOnPort() ?? "无");

for (const rel of ["supervisor.log", "state/instance-restarts.jsonl", "state/instance-restart-latest.json", "state/instance-restart-request.json"]) {
  const p = join(tmpB, rel);
  console.log(`\n=== ${rel}（存在=${existsSync(p)}）===`);
  if (existsSync(p)) console.log(readFileSync(p, "utf8").slice(-1200));
}
