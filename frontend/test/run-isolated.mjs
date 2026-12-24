#!/usr/bin/env node
// 通用隔离 wrapper（Task 0014 · 2026-12-13）：给 UI 契约脚本一个"受控实例"的外壳。
//
// ## 行为
//
//   node frontend/test/run-isolated.mjs [--seed] [--backend] <目标脚本.mjs> [透传参数...]
//
// - 未设 `APP_URL`（门禁默认路径）：起隔离实例（mkdtemp 家目录 + 种子 + 随机端口），
//   以 `APP_URL=<vite>` 跑目标脚本，转发退出码，最后 cleanup（杀子进程、删家目录）。
//   → `pnpm test:ui` = `--seed`（后端 + 种子）；`pnpm test:visual` = 纯 vite（零 API 页面）。
// - 已设 `APP_URL`（调试已有实例的习惯）：直通跑目标，`--seed/--backend` 被忽略
//   （实例是你自己起的，wrapper 不再代管）。
//
// ## 门禁语义
//
// - 用例数不减：wrapper 只是换"被测页面连的那个实例"，不删不改任何断言；
// - 隔离：家目录在 `<LIFEOS_HOME>/tmp/ui-test/<YYYYMMDD>/` 下 mkdtemp（家内 tmp），跑完删除，不读真实 `~/.lifeos` 数据；
// - 退出码 = 目标脚本的退出码（红就是红，不会被 wrapper 吃掉）。
import { spawn } from "node:child_process";
import { launchIsolated } from "./isolated-instance.mjs";

const argv = process.argv.slice(2);
const wantSeed = argv.includes("--seed");
const rest = argv.filter((arg) => arg !== "--seed" && arg !== "--backend");
const [target, ...passthrough] = rest;

if (target === undefined || !target.endsWith(".mjs")) {
  console.error("用法：node frontend/test/run-isolated.mjs [--seed] [--backend] <目标脚本.mjs> [透传参数...]");
  process.exit(2);
}

// 直通路径：调试者自己管实例（`APP_URL=http://127.0.0.1:5192 node frontend/test/ui-contract.mjs` 的习惯不变）
if (process.env.APP_URL !== undefined && process.env.APP_URL !== "") {
  const child = spawn(process.execPath, [target, ...passthrough], { stdio: "inherit" });
  child.once("exit", (code) => process.exit(code ?? 1));
} else {
  const t0 = Date.now();
  const instance = await launchIsolated({ seed: wantSeed, backend: wantSeed });
  process.stderr.write(`[run-isolated] 隔离实例就绪 ${instance.appUrl}（后端 ${instance.backendUrl ?? "无"}，家目录 ${instance.home}，起实例 ${(Date.now() - t0) / 1000 | 0}s）\n`);
  const child = spawn(process.execPath, [target, ...passthrough], {
    stdio: "inherit",
    env: { ...process.env, APP_URL: instance.appUrl, LIFEOS_HOME: instance.home },
  });
  child.once("exit", async (code) => {
    await instance.cleanup();
    process.stderr.write(`[run-isolated] 已清理（临时家目录已删除）\n`);
    process.exit(code ?? 1);
  });
}
