import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.tsx";
import { ToastProvider } from "./design/toast";
import { IconSetContext } from "./design/icon-context";
import { ensureIconSet, iconSetLoaded } from "./design/icon-sets";
import preloadedThemes from "./design/preloaded-themes.json";
import type { IconSetId } from "./design/icon-sets";
import { primeEmojiShortcodes } from "./api/emoji-catalog";
import { installVitals } from "./api/vitals";
import "./index.css";
import { BootErrorBoundary } from "./boot-guard";

/*
 * 真机 Web Vitals（Task 0004 · P1）：在 React 之前装，越早越好。
 * LCP/CLS 靠 `buffered: true` 补回顾历史条目，但 `event` 与 `first-input` 的缓冲窗口有限，
 * 晚装会漏掉首屏交互。`installVitals` 幂等且不抛（观测失败不影响应用）。
 */
installVitals();

/*
 * 主题包缓存（S5）：boot 脚本（index.html，React 之前）只能读 localStorage。
 * 预置的 8 个主题包在构建产物里，这里在**第一次渲染前**写进去，
 * 这样下一次刷新 boot 就能直接用激活主题包的颜色——首帧即最终色（不再 #292828 → #111212 跳一下）。
 */
try {
  if (localStorage.getItem("lifeos.themePacks") === null && preloadedThemes.length > 0) {
    localStorage.setItem("lifeos.themePacks", JSON.stringify(preloadedThemes));
  }
} catch { /* 隐私模式：boot 脚本会退回内置色，不影响可用性 */ }

// 表情短码表（Task 0016）：启动预热一次，之后正文里的 `:id:` 才能渲染成图；失败静默降级成纯文本。
void primeEmojiShortcodes();

// PWA：只在构建产物里注册；开发态避免 Service Worker 缓存 Vite 模块。
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => { /* 安装能力失败不影响应用 */ });
  });
}

/** 图标集（S3）：从 localStorage 读，切换时由设置页写并触发重渲染。
 * 非默认两套按需 `import()`（Task 0003 · P7）：加载完成前 ready=false，AppIcon 用 tabler 渲染；
 * 完成后 bump 一次触发重渲染，所有图标换成目标集。 */
function Root() {
  const [iconSet, setIconSet] = useState<IconSetId>(() => {
    try { return (localStorage.getItem("lifeos.iconSet") as IconSetId) ?? "tabler"; } catch { return "tabler"; }
  });
  const [, bumpIconSetReady] = useState(0);
  useEffect(() => {
    if (iconSetLoaded(iconSet)) return;
    let alive = true;
    void ensureIconSet(iconSet).then(
      () => { if (alive) bumpIconSetReady((tick) => tick + 1); },
      (error: unknown) => { console.error("[icons] 图标集加载失败，继续用 tabler", iconSet, error); },
    );
    return () => { alive = false; };
  }, [iconSet]);
  useEffect(() => {
    const onChange = (event: Event) => {
      const next = (event as CustomEvent<IconSetId>).detail;
      setIconSet(next);
      try { localStorage.setItem("lifeos.iconSet", next); } catch { /* 隐私模式 */ }
    };
    window.addEventListener("lifeos:icon-set", onChange);
    return () => window.removeEventListener("lifeos:icon-set", onChange);
  }, []);
  return (
    <IconSetContext value={{ set: iconSet, ready: iconSetLoaded(iconSet) }}>
      <BootErrorBoundary>
        <ToastProvider>
          <App />
        </ToastProvider>
      </BootErrorBoundary>
    </IconSetContext>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
