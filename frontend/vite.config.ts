import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineConfig, type Plugin } from "vite";

/*
 * 构建版本（Task 0013，案例 C216；Task 0024 收窄到唯一消费者）：buildId 构建期生成一次，
 * **只给 `sw.js` 的缓存 key 用**（`lifeos-shell-<buildId>`）。
 * - buildId = git sha 短码 + 时间戳 36 进制：同一 commit 两次构建也不同（时间戳），必变；
 * - 为什么必须每次构建都变：cache key 恒定 = activate 里 `key !== CACHE` 永假 = 旧缓存永不清除
 *   （C216 的原始根因：界面跑旧 bundle 数日）；
 * - sw.js 的占位符 `__LIFEOS_SW_BUILD__` 在 closeBundle 里替换——public/ 是静态拷贝，
 *   vite 不处理它，只能在产物侧重写。
 *
 * 2026-11-17（Task 0024）删除：此前还向 index.html 注入 `window.__LIFEOS_BUILD__` 并写
 * `dist/version.json`，供前端轮询比对后弹「有新版本」提示条。该提示条的触发条件等同于
 * 用户自己执行构建，没有信息量，整条链路（页面轮询 + 提示条 + version.json）已删除。
 */
function gitShortSha(): string {
  try {
    return execSync("git rev-parse --short=10 HEAD", { encoding: "utf8" }).trim();
  } catch {
    return "nogit"; // 非 git 环境（如 CI 深克隆失败）降级；时间戳仍保证 buildId 必变
  }
}

const buildId = `${gitShortSha()}-${Date.now().toString(36)}`;

function lifeosBuildVersion(): Plugin {
  /*
   * 输出目录必须用**解析后的** `build.outDir`，不能写死 `"dist"`（Task 0002）：
   * 构建入口 `scripts/build.mjs` 可以用 `--out <目录>` 把产物建到暂存目录，
   * 写死的话 sw.js / index.html 会被改写回主路径——宿主正要避免的就是“在跑进程看到半截产物”。
   * 不传 `--outDir` 时解析结果是 `<root>/dist`，与旧行为逐字节一致。
   */
  let outDir = "dist";
  return {
    name: "lifeos-build-version",
    configResolved(config) {
      outDir = config.build.outDir;
    },
    closeBundle() {
      const swPath = join(outDir, "sw.js");
      const sw = readFileSync(swPath, "utf8");
      if (!sw.includes("__LIFEOS_SW_BUILD__")) {
        throw new Error("sw.js 缺少 __LIFEOS_SW_BUILD__ 占位符——缓存 key 无法注入构建版本（Task 0013 契约）");
      }
      // 预缓存清单（Task 0003 · P3）：**只存壳 + 首屏必需文件**——
      // ① 壳：`/`、manifest、图标；② `index.html` 引用的 entry 与其 modulepreload 依赖（含 CSS）。
      // 不再扫 `assets/` 全目录：那里有 sourcemap（调试产物，浏览器正常不请求）与
      // 懒加载面板 chunk（没打开过就不需要，断线打开时由运行时缓存/失败提示兜底）。
      const html = readFileSync(join(outDir, "index.html"), "utf8");
      const firstScreen = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((m) => m[1]);
      const shell = ["/", "/manifest.webmanifest", "/icon.svg", "/apple-touch-icon.png"];
      const precache = [...new Set([...shell, ...firstScreen])].filter((url) => !url.endsWith(".map"));
      writeFileSync(
        swPath,
        sw
          .replaceAll("__LIFEOS_SW_BUILD__", buildId)
          .replaceAll("__LIFEOS_PRECACHE__", JSON.stringify(precache)),
      );
    },
  };
}

/*
 * 后端代理（dev 与 preview 共用同一份）：preview 用于“生产构建 + 真 API”的本地验证
 * （`test:boot` / 断网开壳 / 手工验收）——没有它，preview 页面拿不到 /api，壳能开但无法验证真实数据。
 *
 * `ws: true` 必须显式写：事件通道是 WebSocket（Task 0028 · P3），
 * 而 http-proxy 默认**不转发** upgrade 请求 —— 漏了它，整条事件通道静默失效
 * （表现为：页面能开、但运行点/未读/流式全不动，且控制台只有一句 ws 连接失败）。
 */
const apiProxy = {
  "/api": {
    // 后端地址：默认 43120；调试别的端口时用 VITE_DEV_API=http://127.0.0.1:43121 pnpm dev:web
    target: process.env.VITE_DEV_API ?? "http://127.0.0.1:43120",
    ws: true,
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), lifeosBuildVersion()],
  build: {
    /*
     * **sourcemap 是卡死取证的前提**（Task 0033 · P5）。
     *
     * 为什么需要：卡死时 `Debugger.paused` 给的 location 是**运行时**的
     * （生产产物是 `index-xxx.js:97:7163`，压缩后的行列）。没有 `.map` 就翻译不回源码行，
     * 只能人工对照 —— 那等于没定位到"哪一行"。
     *
     * 代价（实测）：`.js.map` 体积约等于对应 JS；前端产物 896 KB → 多出约 2 MB。
     * 对本地自用的 Life OS 可以忽略（不走公网 CDN、不追求首屏字节数）。
     *
     * `hidden` 而不是 `true`：**不**在 JS 末尾追加 `//# sourceMappingURL` 注释。
     * 理由：注释会让浏览器 DevTools 自动去拉 map（多一次请求），而我们的用场是
     * **离线翻译**（脚本读文件），不需要浏览器自己去拉。文件照样生成。
     */
    sourcemap: "hidden",
    /*
     * vendor 分包（Task 0003 · P2）。
     *
     * 判据是**变更频率**，不是“拆得越碎越好”：
     * - `react`：React/ReactDOM/scheduler 只在升级时变，和业务代码分属两种发布节奏；
     * - `markdown`：marked + dompurify 由消息渲染（首屏）与文件面板（懒加载）共用，
     *   单独成块后两边都不重复打包。
     *
     * 首屏**字节数不变**（这些块仍是同步依赖，浏览器照样要下）；收益在缓存键：
     * 业务代码每次发布都变，而 react 块内容不变、文件名带内容 hash → 设备侧可复用。
     */
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return undefined;
          if (/(^|\/)node_modules\/(react|react-dom|scheduler)\//.test(id)) return "react";
          if (/(^|\/)node_modules\/(marked|dompurify)\//.test(id)) return "markdown";
          return undefined;
        },
      },
    },
  },
  server: { proxy: apiProxy },
  /* 生产构建的本地验证（`test:boot` / 断网开壳）：与 dev 同一份代理，避免 “preview 没有 /api”。 */
  preview: { proxy: apiProxy },
});
