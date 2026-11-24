// 无会话时头部显示"新会话将用的档位"，默认值必须与 Pi 的默认常量一致。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_PI_THINKING_LEVEL } from "../src/assembly.ts";

/**
 * Pi 的 `DEFAULT_THINKING_LEVEL` 从哪读（2026-11-24 改，同 main `a9d98b9` 的同一处修复）。
 *
 * 旧写法读的是 **submodule 源码** `../pi/packages/coding-agent/src/core/defaults.ts`。
 * pi 已改成 npm 依赖 1.6.0（`b662503`），仓内不再有 `pi/`，那条路径永远不存在 ——
 * 于是这条守卫从"Pi 改了会红"变成了"每次都红"，红的原因与它要守的规则无关。
 *
 * 现在读**已安装包的 dist 产物**，守的仍是"实际跑的那份 Pi"：
 * 用 `import.meta.resolve` 拿包根（`dist/index.js`），再取同一目录下的 `core/defaults.js`。
 * 比写死 `../node_modules/<包名>/dist/...` 少一个前提——不需要假设包名到 node_modules 的相对位置
 * （pnpm 下 node_modules 里是软链，写死的路径与真正被加载的那份可能不是同一个目录）。
 *
 * 为什么不直接 import 那个常量：`DEFAULT_THINKING_LEVEL` 不在 pi 的 public API
 * （根导出实测 157 个、含 THINKING 的 0 个；exports map 只放行 `.` 与 `./rpc-entry`），只能读实现文件。
 */
function piDefaultsSource() {
  const entry = import.meta.resolve("@earendil-works/pi-coding-agent");
  return readFileSync(join(dirname(fileURLToPath(entry)), "core", "defaults.js"), "utf8");
}

test("默认思考档位与 Pi 的 DEFAULT_THINKING_LEVEL 一致（Pi 改了这里会红）", () => {
  const source = piDefaultsSource();
  const match = /export const DEFAULT_THINKING_LEVEL[^=]*=\s*"([^"]+)"/.exec(source);
  assert.ok(match !== null, "没能从已安装的 pi-coding-agent 的 core/defaults.js 里读到 DEFAULT_THINKING_LEVEL");
  assert.equal(DEFAULT_PI_THINKING_LEVEL, match[1], "我们的默认档位必须等于 Pi 的默认值");
});

test("默认档位是合法档位之一", () => {
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  assert.ok(levels.includes(DEFAULT_PI_THINKING_LEVEL));
});
