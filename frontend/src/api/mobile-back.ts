/**
 * 手机聊天页的「返回」往哪一层退（Task 0002 · feature f-ak1atrehekpe）。
 *
 * ## 为什么要有这个纯函数
 *
 * 返回栈的语义只有一条：**有站内来源就退一步，没有历史就回根**。
 * 参考 LobeHub `src/features/Pages/MobilePageHeader/index.tsx`：
 * `location.key === 'default' ? '/' : navigate(-1)`（baseline「手机返回栈 / 全屏表面」行）。
 * 我们没有 router，也就没有 history key —— 用「这条会话是不是从手机导航里选的」当来源标记，
 * 判定本身放在这里，组件只执行返回的动作（`specs/code/frontend/code.md` 2.13）。
 *
 * 三种落点：
 * - `sessions`：从手机导航的会话列表进来 → 退一层到当前 Agent/项目的会话列表；
 * - `projects`：从导航进来但当前没有选中项目（异常态）→ 退到项目列表，仍只退一层；
 * - `agents`：直接进入（深链 / 通知 / 冷启动恢复）→ 无站内历史可退，回根（助手列表）。
 *
 * ## 不做什么
 *
 * 不读 `window.history.length`：它包含进入应用之前的页面（新标签页从 about:blank 起跳
 * 也能 ≥2），分不清「站内来源」与「外面那页」。也不改 URL 三键语义（`entry-target.ts`）。
 *
 * 纯函数、无 IO、无 DOM —— 四种组合由 `test/mobile-back.test.mjs` 穷举。
 */

export type MobileChatBackTarget = "sessions" | "projects" | "agents";

/**
 * @param fromNav  当前会话是否由手机导航的叶子动作（选会话 / 新建会话）打开
 * @param projectId 当前选中项目；`undefined` = 没有项目，sessions 层无内容可列
 */
export function mobileChatBackTargetOf(input: { fromNav: boolean; projectId: string | undefined }): MobileChatBackTarget {
  if (!input.fromNav) return "agents";
  return input.projectId === undefined ? "projects" : "sessions";
}
