// 0088 证据：本轮实际生效的 profile 文件名 + 全部 file-write 行
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

const dir = join(homedir(), ".lifeos", "state", "sandbox");
const files = readdirSync(dir).filter((name) => name.endsWith(".sb"))
  .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
  .sort((a, b) => b.mtime - a.mtime);
const newest = files[0];
console.log(`最新 profile: ${newest.name}（${Math.round((Date.now() - newest.mtime) / 1000)}s 前）`);
const text = readFileSync(join(dir, newest.name), "utf8");
console.log("file-write 行：");
for (const line of text.split("\n")) {
  if (line.includes("file-write")) console.log("  " + line.trim());
}
console.log(`agents/architect 在写白名单: ${text.includes("/agents/architect")}`);
console.log(`agents/coder 在写白名单: ${text.includes("/agents/coder")}`);
console.log(`state/ext 在写白名单: ${text.includes("/state/ext")}`);
