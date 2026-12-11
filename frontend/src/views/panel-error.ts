/**
 * 面板边界错误的归因（W7b）。
 *
 * 背景：`ChunkBoundary` 同时兜两类错误——**chunk 网络加载失败**与**面板渲染/数据错误**。
 * 之前两者共用一句「网络恢复后重试」，于是数据错误（如审计行 null 透传的 TypeError）
 * 被说成网络问题，用户会去查网络，而真正要修的是代码。错误归因错了，重试就永远不成功。
 *
 * 判据：浏览器对动态 import 失败给出的消息是固定几种（Vite/WebView 都是同一族）；
 * 都不匹配 → 视为渲染/数据错误。纯函数，便于单测。
 */
const CHUNK_MESSAGE = [
  "failed to fetch dynamically imported module",
  "error loading dynamically imported module",
  "importing a module script failed",
  "failed to load module script",
  "loading chunk",
];

export type PanelErrorKind = "network" | "render";

export function classifyPanelError(error: unknown): PanelErrorKind {
  const name = (error as { name?: unknown })?.name;
  if (name === "ChunkLoadError") return "network";
  const message = String((error as { message?: unknown })?.message ?? error ?? "").toLowerCase();
  return CHUNK_MESSAGE.some((needle) => message.includes(needle)) ? "network" : "render";
}
