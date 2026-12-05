#!/usr/bin/env node
// 开发实例的模型配置种子（Task 0001 · 2026-12-05 补充）。
//
// 契约测试里"发送消息"的用例需要真的跑一轮模型；开发实例家目录装出来没有
// config/models.json（含密钥，永不进 Git）→ 模型调用失败 → 一批依赖"有回复"的
// 断言级联空跑。本工具把主家目录的模型配置**复制**到独立家目录（同一台机器，
// 不出本机；目标是 ~/.lifeos-dev/<task>，写真实家目录会被 LIFEOS_HOME 防呆拒绝）。
//
//   LIFEOS_HOME=~/.lifeos-dev/0001 node scripts/seed-dev-home.mjs --models
import { copyFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const home = resolve(process.env.LIFEOS_HOME ?? "");
const real = resolve(join(homedir(), ".lifeos"));
if (home === real || home.startsWith(real + "/")) throw new Error("拒绝：LIFEOS_HOME 指向真实家目录");
for (const name of ["models.json", "settings.json", "auth.json"]) {
  const src = join(real, "config", name);
  if (!existsSync(src)) continue;
  copyFileSync(src, join(home, "config", name));
  console.log(`${name} → ${join(home, "config", name)}`);
}
console.log("完成。记得重启后端（config 启动时读取）。");
