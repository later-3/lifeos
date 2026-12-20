// P4 bare 轮收尾：等 runner 写 latest → 打印 jsonl + latest + 新实例探活（evidence 用，不是测试套件）
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const home = process.argv[2];
if (!home) { console.error("用法：node 0009-round-check.mjs <隔离家目录> [端口]"); process.exit(2); }
const port = process.argv[3] ?? "43130";

const latestPath = join(home, "state", "instance-restart-latest.json");
const deadline = Date.now() + 150_000;
let latestText;
while (Date.now() < deadline) {
  if (existsSync(latestPath)) { latestText = readFileSync(latestPath, "utf8"); break; }
  await new Promise((r) => setTimeout(r, 2000));
}
console.log("=== latest.json ===");
console.log(latestText ?? "（150s 内未出现——H3 场景？runner 还在跑或已死）");
try {
  console.log("=== instance-restarts.jsonl ===");
  console.log(readFileSync(join(home, "state", "instance-restarts.jsonl"), "utf8"));
} catch (e) { console.log("jsonl 读不到:", String(e)); }
try {
  const res = await fetch(`http://127.0.0.1:${port}/api/runtime`, { signal: AbortSignal.timeout(2000) });
  console.log(`=== 新实例探活：${res.status} ===`);
} catch { console.log("=== 新实例探活：不可达 ==="); }
