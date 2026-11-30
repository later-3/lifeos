/**
 * 路径片段的白名单：只认"一个正常的目录名"。
 *
 * ## 为什么单独成模块
 *
 * 这个判据有多个消费者（`room.ts`、`session-queue.ts`，将来还会有别的"讲 id 直接进 join()"的地方），
 * 而它原来长在 room.ts 里 —— 于是任何想用它的模块都得 import room.ts，
 * 而 room.ts import 了 agent-host.ts。实测后果：`session-queue.ts` 一旦 import 它，
 * 单元测试里 `import("../src/session-queue.ts")` 就会连环加载 agent-host，
 * 而 agent-host 在模块顶层调 `setQueueChangeListener` —— 那时 session-queue 的 `onChange`
 * 还没初始化完（TDZ），报 `Cannot access 'onChange' before initialization`。
 *
 * 判据本身与"房间"无关，它回答的是"这个字符串能不能当一级目录名"。
 *
 * ## 为什么必须有这条判据（`api.md` 2.5 与 `fs.ts` 是同一个来源）
 *
 * `projectId` / `roomId` / `sessionId` 都是**模型或 HTTP 参数**，而它们直接进 `join()`。
 * 没有这道判据时，`projectId = "../../outside/manifest"` 能让建房把
 * `rooms/<id>/`（room.json + AGENTS.md + log.md）**建到家目录之外**
 * （reviewer 0005 · P7-a 实测，我也独立复现过）。
 *
 * 为什么不用"能读到 project.json"当合法性判据：`../../x/manifest` 恰好也能读到 ——
 * 那是"路径恰好指向一个存在的目录"，不是"这个 id 合法"。
 *
 * 为什么带点号但仍挡 `..`：历史目录名里可能有 `.`（如 `0019-probe-repo`），
 * 但 `..` 是唯一能让 join 跑出父目录的片段 —— 单独挡它。
 */
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** 这个片段能不能安全地当一级目录名（不含 `/`、不含 `..`、不以点开头）。 */
export function isSafeSegment(value: string): boolean {
  return SAFE_SEGMENT.test(value) && !value.includes("..") && !value.startsWith(".");
}
