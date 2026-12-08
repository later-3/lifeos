/**
 * 图标集上下文（Task 0015 · S3；Task 0003 · P7 加 `ready`）。
 *
 * 为什么用 Context 而不是全局变量：`AppIcon` 在深层组件树里被大量调用，
 * 走 Context 才能让"切换图标集"这一件事只触发一次重渲染，且天然跟随 React 生命周期。
 * 默认值 tabler —— 与 A1 的行为一致（没配置时不改变任何东西）。
 *
 * `ready` 回答"当前集是否已加载"：非默认两套按需 `import()`（见 icon-sets.tsx），
 * 加载完成时 context 值变化一次 → 所有 AppIcon 从 tabler 回退切到目标集，不需要每个图标各自订阅。
 */
import { createContext, useContext } from "react";
import type { IconSetId } from "./icon-sets";

export type IconSetState = { set: IconSetId; ready: boolean };

export const IconSetContext = createContext<IconSetState>({ set: "tabler", ready: true });

export function useIconSet(): IconSetId {
  return useContext(IconSetContext).set;
}

export function useIconSetState(): IconSetState {
  return useContext(IconSetContext);
}
