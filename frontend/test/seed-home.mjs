// UI 契约测试的种子家目录（Task 0014 · 2026-12-13）。
//
// ## 职责
//
// 给 `frontend/test/isolated-instance.mjs` 一个语义入口：把一个 mkdtemp 目录变成
// `test:ui` 需要的形状——安装（仓库模板：lifeosagent + workspace + welcome 会话）
// + 6 条固定 id 的种子会话（第 1 条 24 条消息，含 system 分区 / toolResult / usage）。
//
// ## 为什么固定这些参数
//
// `ui-contract.mjs` 的断言依赖的形状（都在隔离 home 上确定，不再看用户家目录的脸色）：
//   · ENTRY_URL 选 `counts.total` 最大的非默认会话 → 种子第 1 条（24 条）必中；
//   · 聚合数量夹具要 ≥6 条会话 → `sessions: 6`；
//   · system 分区遍历要"前 12 条里有 sections" → 种子第 1 条首轮就是；
//   · "welcome" 会话行（hover 几何断言）→ 仓库模板自带（`de64dc0a-…`，install 复制）。
//
// 实现从 `scripts/seed-home-core.mjs` import（同一件事只有一处源头）；
// 开发实例的 CLI 入口是 `scripts/seed-dev-home.mjs`（`pnpm test:seed`）。
import { installInto, seedSessions } from "../../scripts/seed-home-core.mjs";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/*
 * 夹具模型配置（Task 0014）：隔离家目录没有 `config/models.json`（模板不含密钥文件），
 * 而两条断言依赖它：
 *   · 「块头带 token 与占窗口比例」——前端拿 `/api/models-config` 反查模型窗口
 *     （`SessionHistory.tsx:320` 只认 `contextWindow` 为数字的模型，查不到就不显示）；
 *   · 「无会话时头部显示默认模型」——有效默认 = Agent 配置 → settings → **模型清单第一项**
 *     （`src/server.ts` resolveModelChoice）；清单为空就没有默认模型段。
 * 写一份**无密钥**的占位配置：baseUrl 指向不可路由地址，真正的模型调用必然失败
 * ——测试里的“发送”要么被 route mock 拦、要么走 WS 假帧，从不真的调模型；
 * 若未来有人意外打通真实调用，这里会以“连接失败”响出来而不是打真模型。
 */
function writeFixtureModelsConfig(target) {
  const dir = join(target, "config");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "models.json"), JSON.stringify({
    providers: {
      seed: {
        baseUrl: "http://127.0.0.1:9/v1",
        apiKey: "seed-not-a-real-key",
        models: [{ id: "seed-large", name: "Seed Large（测试夹具）", contextWindow: 200000 }],
      },
    },
  }, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
}

/**
 * 把 `target` 变成 UI 契约测试用的种子家目录（幂等：已安装则跳过安装，种子会话固定 id 可重跑）。
 * @returns 种子会话清单（core 的返回，含固定 sessionId 与消息数）
 */
export async function prepareSeedHome(target, {
  agent = "lifeosagent",
  project = "workspace",
  messageCount = 24,
  sessions = 6,
} = {}) {
  const empty = !existsSync(target) || readdirSync(target).length === 0;
  if (empty) await installInto(target, { quiet: true });
  writeFixtureModelsConfig(target);
  return seedSessions({ target, agent, project, messageCount, sessions });
}
