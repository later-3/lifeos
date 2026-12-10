// 本机局域网地址（唯一实现）。
//
// 用途有两处，共用这一份：
// - 启动日志（`src/main.ts`）：告诉用户"同一 Wi-Fi 下用哪个地址打开"；
// - `GET /api/lan`：设置页「复制链接」要生成**别人能打开**的地址 —— 用 `window.location.origin`
//   从回环地址打开时复制出来是 `127.0.0.1`，发给别人打不开。
//
// 判据只有两条：`family === "IPv4"` 且 `internal === false`（回环被 `internal` 排除；IPv6 对手机没用）。
// 找不到就返回空数组 —— **不编地址**，调用方各自决定"没有就跳过/返回空列表"。
import { networkInterfaces } from "node:os";

export function lanAddresses(): string[] {
  const out: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) out.push(entry.address);
    }
  }
  return out;
}
