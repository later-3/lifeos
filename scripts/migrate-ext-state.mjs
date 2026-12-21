#!/usr/bin/env node
// 迁移：~/.agent-reach → <LIFEOS_HOME>/state/ext/agent-reach/.agent-reach（Task 0084）。
//
// **默认 dry-run**：只打印将做什么，不动用户数据；`--apply` 才真迁移。
// 保留原结构（agent-reach 的 CONFIG_DIR = HOME/.agent-reach，重定向后的 HOME 即
// state/ext/agent-reach/，所以落点是它下面的 .agent-reach）。
// 迁移后原目录保留不删（回滚 = 把目录移回去；确认无误后由 owner 手动清）。
import { existsSync, mkdirSync, readdirSync, statSync, cpSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const argv = process.argv.slice(2);
const apply = argv.includes("--apply");
const lifeosHome = resolve(process.env.LIFEOS_HOME ?? join(homedir(), ".lifeos"));

const source = join(homedir(), ".agent-reach");
const extHome = join(lifeosHome, "state", "ext", "agent-reach");
const target = join(extHome, ".agent-reach");

const sizeOf = (p) => {
  let total = 0;
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      const cur = join(d, name);
      const st = statSync(cur);
      if (st.isDirectory()) walk(cur);
      else total += st.size;
    }
  };
  try { walk(p); } catch { /* unreadable counts as 0 */ }
  return total;
};

console.log(`source: ${source}（存在=${existsSync(source)}）`);
console.log(`target: ${target}`);
if (!existsSync(source)) {
  console.log("没有可迁移的数据（source 不存在）——无事可做。");
  process.exit(0);
}
if (existsSync(target)) {
  console.error(`target 已存在：${target}\n不覆盖（防误删已有登录态）。若确要覆盖，先手动移走 target。`);
  process.exit(1);
}
console.log(`大小: ${sizeOf(source)} bytes；文件数(顶层): ${readdirSync(source).length}`);
console.log(apply ? "模式: **apply（真迁移）**" : "模式: dry-run（不动任何数据；加 --apply 真迁移）");

if (!apply) {
  console.log("将执行：mkdir -p extHome → cp -R source target → 验证 → rm 源目录留档不删（本脚本不删源）");
  process.exit(0);
}

mkdirSync(extHome, { recursive: true });
cpSync(source, target, { recursive: true });
const copied = existsSync(target) && sizeOf(target) > 0;
if (!copied) {
  console.error("复制后校验失败：target 为空。中止（源未动）。");
  process.exit(1);
}
console.log(`已迁移：${source} → ${target}`);
console.log("源目录保留未删（确认无误后由 owner 手动清理）。");
