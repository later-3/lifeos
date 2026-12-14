// P2-5 基准：owedReceiptsOf 的两种读法在真实会话目录上的耗时/内存。
// 只读操作，不动任何文件。修前 = 整文件 readFile + split；修后 = createReadStream + readline 逐行过滤。
// 运行：node --experimental-strip-types evidence/bench-receipts.mjs
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { resolveHome } from "../src/home.ts";

const AGENT = process.argv[2] ?? "coder";
const ENTRY = "lifeos_pending_receipt";
const RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

async function listFiles(agentId) {
  const projectsDir = join(resolveHome(), "agents", agentId, "projects");
  const projects = await readdir(projectsDir).catch(() => []);
  const out = [];
  for (const projectId of projects) {
    const dir = join(projectsDir, projectId, "sessions");
    for (const file of await readdir(dir).catch(() => [])) {
      if (!file.endsWith(".jsonl")) continue;
      out.push({ dir, file, path: join(dir, file) });
    }
  }
  return out;
}

// 修前：整文件读进内存
async function scanOld(path) {
  const { readFile } = await import("node:fs/promises");
  const raw = await readFile(path, "utf8").catch(() => "");
  if (!raw.includes(ENTRY)) return 0;
  let hits = 0;
  for (const line of raw.split("\n")) if (line.includes(ENTRY)) hits += 1;
  return hits;
}

// 修后：流式逐行过滤
async function scanNew(path) {
  const rl = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  let hits = 0;
  for await (const line of rl) if (line.includes(ENTRY)) hits += 1;
  return hits;
}

async function bench(name, fn) {
  global.gc?.();
  const heapBefore = process.memoryUsage().heapUsed;
  let peak = heapBefore;
  let sampler;
  const t0 = performance.now();
  sampler = setInterval(() => { const h = process.memoryUsage().heapUsed; if (h > peak) peak = h; }, 5);
  let hits = 0, files = 0;
  for (const f of await listFiles(AGENT)) { files += 1; hits += await fn(f.path); }
  clearInterval(sampler);
  const ms = performance.now() - t0;
  console.log(`${name}: ${files} 文件, ${hits} marker 行, ${(ms).toFixed(0)} ms, 堆峰值 ${(peak / 1024 / 1024).toFixed(1)} MB（基线 ${(heapBefore / 1024 / 1024).toFixed(1)} MB）`);
}

const files = await listFiles(AGENT);
let totalBytes = 0;
for (const f of files) totalBytes += (await stat(f.path).catch(() => ({ size: 0 }))).size;
console.log(`目录事实：${files.length} 个会话文件，共 ${(totalBytes / 1024 / 1024).toFixed(0)} MB（agent=${AGENT}）`);
await bench("修前 整文件 readFile ", scanOld);
await bench("修前 第二遍（页缓存热）", scanOld);
await bench("修后 流式 readline     ", scanNew);
await bench("修后 第二遍（页缓存热）", scanNew);
process.exit(0);
