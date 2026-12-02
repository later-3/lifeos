/**
 * 草稿的存取（composer 的 `localStorage` 那一层）—— Task 0043。
 *
 * ## 为什么要单独一个纯模块
 *
 * 搬 Composer 之前，草稿的读写都在 `App.tsx`（一个 effect + 一个 `writeDraftFor`），
 * 现在读写都跟着 `text` 进了 `views/Composer.tsx` —— 也就是**两处**都要碰同一个键：
 *
 *  - Composer：切 `draftKey` 时读、每次改动写；
 *  - App：首条消息被拒后"退回草稿态"，**必须在切键之前**把文字写到新键
 *    （`setSessionId(undefined)` 之后 Composer 会立刻去读新键，那时写已经晚了）。
 *
 * 键名与读写规则如果各写一份，两处一旦漂移就是"草稿静默消失"——**不会报错**
 * （`specs/code/api/api.md` 2.7：同一个对象只有一个形状、一处实现）。
 * 所以键前缀与读写三件事都收在这里，两边都调它。
 *
 * ## 边界
 *
 * `localStorage` 在隐私模式 / 配额满时会抛。草稿是**尽力而为**的便利功能，不是数据源
 * （事实源是服务端会话），所以这里吞掉异常返回空串——但只在**这一处**吞，
 * 调用方不用各自再套一层 try（那才是"静默失败"的温床）。
 */

/** 键前缀。草稿按"归属"分键：有会话 = 会话 id；草稿态 = `agentId/projectId`。 */
export const DRAFT_PREFIX = "lifeos.draft.";

/** 读某个归属的草稿；没有就空串（草稿不存在与空草稿是同一件事：都是"没写东西"）。 */
export function readDraft(key: string | undefined): string {
  if (key === undefined) return "";
  try { return localStorage.getItem(`${DRAFT_PREFIX}${key}`) ?? ""; } catch { return ""; }
}

/**
 * 写某个归属的草稿。
 *
 * 空串 = **删掉这个键**（不是存一个空串）：否则"用户清空过草稿"和"从没写过"在存储里
 * 长得一样，而前者遇到"恢复上次内容"这类逻辑会被当成有内容。
 */
export function writeDraft(key: string | undefined, text: string): void {
  if (key === undefined) return;
  try {
    if (text === "") localStorage.removeItem(`${DRAFT_PREFIX}${key}`);
    else localStorage.setItem(`${DRAFT_PREFIX}${key}`, text);
  } catch { /* 隐私模式 / 配额满：草稿是便利功能，丢了不影响正确性 */ }
}
