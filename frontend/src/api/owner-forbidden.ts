/**
 * 访客身份抢占（R2.1-133）的兜底信号总线：fetch-timeout 在「403 且文案含只允许主人使用」时调
 * `markOwnerForbidden()`，App 启动时 `onOwnerForbidden()` 订阅亮「回到主人」横幅。
 *
 * 为什么不是 CustomEvent/window：单测在 Node 里跑，Node 的 globalThis 没有 addEventListener；
 * 一个 Set + 两个函数在两端行为一致，也天然免掉事件名的字符串耦合。
 * 主判定是 `/api/me` 的 kind（App 自己做）；这里只承载「壳开着时被抢」的兜底，重复触发无害（setState 同值）。
 */

type Listener = () => void;

const listeners = new Set<Listener>();

/** fetch-timeout 判定命中后调（重复调无害：订阅方 setState 同值，React 自动吞掉）。 */
export function markOwnerForbidden(): void {
  for (const fn of [...listeners]) fn();
}

/** 订阅抢占信号，返回退订函数（App effect 的 cleanup 直接用）。 */
export function onOwnerForbidden(fn: Listener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
