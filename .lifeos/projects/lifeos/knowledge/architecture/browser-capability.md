# 浏览器能力：两个工具、一张归属表、七个坑

> 事实（现状实现 + 实测结论）。决策过程与淘汰理由见 architect 的 `23-browser-decision.md`（2026-12-09 定稿）。
> 本文只写"在我们仓里怎么用、边界在哪、踩过什么"。

## 1 两个工具，各管一段（不是替代关系）

| 工具 | 是什么 | 什么时候用 | 进 CI |
|---|---|---|---|
| **`playwright-core`**（**仓库依赖** `1.62.1`） | 脚本：先想清楚要断言什么，再一次跑完 | **S2 可重放 E2E**、视觉基线、界面契约 | **是** |
| **`agent-browser`**（devDep `0.45.0`，CLI） | 眼睛和手：看一步、走一步 | **S1 开发自测**、**S3 架构/检视验收**（看一眼页面） | 不建议 |

实测（同一任务：注册→会话→发消息→pending→主人打开）：

| 指标 | agent-browser（CLI + refs） | Playwright 脚本 |
|---|---|---|
| 完成时间 | ≈19s | **8.5s** |
| Agent 调用次数 | ≈26 | **1** |
| 上下文占用 | ≈5K 字符（快照回传） | **0**（脚本不回传） |
| 需要人给 selector | 否（`@eN` refs） | 否（role/text） |
| 半路改主意 | **强** | 弱（要改脚本重跑） |

结论：脚本赢在成本与 CI，agent-browser 赢在"边看边走"。**同类只留一个**的判据在这里是"能力类型不同"，不是重叠。

## 2 场景归属表

| 场景 | 用什么 | 依据 |
|---|---|---|
| S1 开发自测（改完看一眼） | agent-browser（自己起 Chromium） | refs 不用给 selector；每步可见；≈5K 字符可接受 |
| S2 可重放 E2E（红/绿） | Playwright core（归仓库） | 1 次调用、8.5s、可断言可重放、进 CI |
| S3 架构/检视验收 | agent-browser（`snapshot` + `screenshot` + `console`/`errors`） | 不写脚本，看一眼就判断 |
| S4 访客/主人 UI | 已并入 S2：`scripts/e2e/guest-ui.mjs`（P1 7/7） | 真浏览器跑全流程 |
| S5 多 Agent 并行 | **各 `--session` 自己起浏览器**（**不是 `--cdp`**） | `--cdp` 共享 cookie（P5 失败）；每 `--session` 独立 daemon + 浏览器 + profile |
| S6 通用网页/登录态 | 不做 | 无需求；要时再评估 chrome-devtools-mcp |
| 安全边界 | agent-browser 的 `--allowed-domains` + `--action-policy` + `--content-boundaries` **+ 我们的端口守卫** | 它挡域名**不挡端口**；43120 是用户实例 |

## 3 我们写的两个小东西

| 产物 | 位置 | 作用 |
|---|---|---|
| 端口守卫 | `scripts/browser/guard.mjs`（`pnpm browser`） | 只放行 `http://127.0.0.1:<--port>`；拒 43120/5173/`file://`/非 loopback；自动带 `--allowed-domains 127.0.0.1 --action-policy <default:deny 策略> --content-boundaries --max-output 20000`；退出码 2 = 被守卫拒绝 |
| 用法文档 | 本文件 + `scripts/e2e/README.md` + 两份 README 的「看一眼页面」 | 让人和 Agent 知道走哪条路 |

**不做**：不写 Pi tool（`tool-policy` 不动；S1/S3 经 `bash` 调 CLI 即可）、不装 `-g`、不下 Chrome for Testing
（用 `AGENT_BROWSER_EXECUTABLE_PATH` 指向已有 Chromium，**不跑** `agent-browser install`）。

## 4 依赖：归仓库，不回退别人的缓存

- `playwright-core@1.62.1` 在根 `package.json` 的 `devDependencies`（与曾被借用的 Codex 缓存**同版本**，零行为漂移）。
- 载入顺序统一为：`PLAYWRIGHT_CORE` 环境变量 → `frontend/node_modules/playwright-core` → `node_modules/playwright-core`。
  **不再有** `~/.cache/codex-runtimes/...` 这一档——那种回退只在装了 Codex 的机器上存在，等于把"能不能跑测试"绑在别人的目录上。
- 2026-12-09 清掉的地方：`frontend/test/ui-contract.mjs`、`scripts/visual-matrix.mjs`、`frontend/test/header-strip.mjs`、
  `frontend/test/turn-heads.mjs`、`scripts/e2e/guest-ui.mjs`。

> ⚠ 存量：`frontend/test/` 里仍有一批一次性脚本用**硬编码绝对路径** `import pw from "/Users/<name>/.cache/codex-runtimes/..."`。
> 它们不在门禁里（`pnpm verify` 不跑），但换机器必崩。清理方式与上面同一套候选链，列入 todo。

## 5 七个坑（写进 skill，防再踩）

1. `--cdp` 模式下**所有 session 共享 cookie** → 并行必须让它自己起浏览器。
2. `--cdp` **拒绝** `--allowed-domains` → 安全策略只在自起浏览器上生效。
3. `--action-policy` 的 `{"deny":[…]}` 形态**被接受但静默不生效**；必须 `{"default":"deny","allow":[…]}`（守卫已内置）。
4. `--allowed-domains` 挡域名**不挡端口**（`127.0.0.1:43120` 能过）→ 端口守卫必须在入口。
5. 主人与访客共用同一个 `--cdp` 浏览器时要先清 cookie，否则 owner 带着访客 cookie 崩。
6. **stale ref**：导航/DOM 变化后必须重新 `snapshot`（实测重试过 3 次）。
7. 安装带 ~19MB 原生二进制（按平台 optionalDependencies）；`--omit=optional` 会缺二进制。

## 6 怎么验（可执行）

```bash
# 门禁里的两套（需要开发实例；APP_URL 用 localhost，不写 127.0.0.1 —— vite 只监听 ::1）
APP_URL=http://localhost:<web-port> pnpm test:ui       # 界面契约
APP_URL=http://localhost:<web-port> pnpm test:visual   # 48 张视觉基线（4 主题 × 12 取景框）

# 端口守卫活体检查（拒绝路径不需要浏览器）
node scripts/browser/guard.mjs --port 43120 open http://127.0.0.1:43120/   # → 拒绝，exit 2
node scripts/browser/guard.mjs --port 5300 open http://example.com/        # → 拒绝，exit 2

# 真浏览器走一遍（需要 AGENT_BROWSER_EXECUTABLE_PATH）
AGENT_BROWSER_EXECUTABLE_PATH="<现有 Chromium>" pnpm browser --port <dev-port> open http://127.0.0.1:<dev-port>/
AGENT_BROWSER_EXECUTABLE_PATH="<现有 Chromium>" pnpm browser --port <dev-port> snapshot -i
```

## 7 出处

- 定稿与淘汰理由：`23-browser-decision.md` §2（P1–P6 实测表）、§4（每个落选者输在哪条判据）。
- 实测证据：e2e-tester task 0006 的 `evidence/p1-p3-report.md`、`evidence/p4-p6/report.md`（commits `cfa7d8a`、`13ef01b`、`f155111`、`a66c0f8`）。
- 上游文档：agent-browser `docs/content/docs/security.mdx`（threat model / allowlist / action policy / content boundaries）、
  `configuration.mdx`（`AGENT_BROWSER_EXECUTABLE_PATH`、`SESSION`、`CDP`）、`README.md:52`（每 `--session` 独立 daemon + 浏览器）。
