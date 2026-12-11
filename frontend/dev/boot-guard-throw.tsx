/**
 * 启动兜底的**崩溃取景页**（只为 `frontend/test/boot-guard.mjs` 提供"根组件 throw"的真实场景）。
 *
 * 为什么单开一个 dev 页，而不是在产品里留"抛错开关"：
 * 产品路径不该有埋点式测试钩子；这里的文件名 `*-throw` 与 purpose 一眼可见，也不进产品入口。
 */
import { createRoot } from "react-dom/client";
import { BootErrorBoundary } from "../src/boot-guard";
import "../src/index.css";

function Boom(): never {
  throw new Error("启动取景页：故意抛出的渲染异常（boot-guard 测试用）");
}

createRoot(document.getElementById("root")!).render(
  <BootErrorBoundary>
    <Boom />
  </BootErrorBoundary>,
);
