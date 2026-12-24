# 沙箱（seatbelt）运行时

> 背景：Agent 的 bash 命令被 0068 沙箱（macOS seatbelt profile）包裹。
> 本文件记录运行时的行为、已知限制、以及遇到 SIGSEGV / EPERM 时的标准动作。

## 遇到 SIGSEGV / EPERM 时的标准动作

1. **跑取证脚本**：`node scripts/sandbox-diag.mjs "被测命令"`（必须在**宿主终端**跑，Agent 的 bash 在沙箱内跑不了 `log` 命令）
2. **把拒绝项交架构判断** → 加精确允许（不是关沙箱）
3. **不要**引入"测试豁免开关"（那是用户的策略决定）

## 外部工具在沙箱里（Task 0084，2026-12-20 用户拍板）

**网络默认放开**：`config/sandbox.json` 缺省 = `{network:"allow"}`（文件不存在 / 坏 JSON / 值不认识都算缺省）；
只有显式 `{"network":"deny"}` 才关。guest 与 none 永远只有 loopback（`profile.ts` 的 `!guestLike` 不动）。
启动打一条 info（`main.ts`）让"现在开没开"可查。

**状态目录统一在 Life OS 下**：外部工具的 `HOME` 重定向到 `~/.lifeos/state/ext/<name>/`，
沙箱通过 `PATH_RULES` 的 `ext-state`（`state/ext/**`，owner/agent `rw`，guest/none `none`）放行，
并在 `writeAllowPaths` 里显式加入（写是 allow-only，只"不 deny"不够）。
**这是第一条对 agent 开放写的家目录路径**——`state/` 其余部分对 agent 仍是 `none`（具体度更高，不放宽邻居）。

**家内临时根 `tmp/`（一切归家 C1 · feat f-qaw5zxw33ft5）**：`ruleWriteRootsOf` 的 owner/agent 分支加入
`resolve(lifeosHome, "tmp")`（与 `state/ext` 同位置；guest/none 保持空根）——写守卫层的
`WRITABLE_PREFIXES` 早已放行 `tmp/**`（`src/authorize/path.ts:495`），沙箱层原先没有；
测试入口 wrapper（`scripts/run-tests.mjs`）把 `TMPDIR/TMP/TEMP` 拨到 `<home>/tmp/tests/<YYYYMMDD>/run-*`，
沙箱不放行它，Agent 会话里跑 `pnpm test` 第一步 `mkdir` 就 EPERM（S17 / P0）。
本轮**不收紧** `writeAllowPaths` 里对 `process.env.TMPDIR` 的放行（不是硬拦；要收紧另立）。

**git 向上发现封顶（C5 · Task coder/lifeos/f-qaw5zxw33ft5/0007）**：`~/.lifeos` 本身是 git 仓，
而 wrapper 把 TMPDIR 拨到它里面 → 测试的临时家目录（`mkdtemp(tmpdir())`）里的 `git -C` 会向上发现
`~/.lifeos` 仓（`branch already exists` / `index.lock`）。wrapper 给子进程设
`GIT_CEILING_DIRECTORIES=runDir`（已有值用 `path.delimiter` 拼接保留；`scripts/run-tests-core.mjs`
`gitCeilingDirectoriesOf`）。注意：**不走 git 的目录推断不认这个变量**——`src/sandbox/profile.ts`
的 `gitDirsOf` 沿文件系统向上找 `.git`、`seed-dev-home.mjs` 的「不得指向真家目录」按前缀判断；
写夹具/测试时不要假设 `tmpdir()` 在 git 仓外或真家目录外（`specs/code/testing/testing.md` §2.38）。

| 工具 | 出网 | 状态目录（HOME） | 落法 |
|---|---|---|---|
| agent-reach | 要 | `~/.lifeos/state/ext/agent-reach`（其 `CONFIG_DIR = HOME/.agent-reach`） | 调它的进程设 `HOME=…` |
| gh | 要 | `~/.lifeos/state/ext/gh` | 同上（或 `GH_CONFIG_DIR`） |
| yt-dlp | 要 | `~/.lifeos/state/ext/yt-dlp` | 同上 |
| pnpm / git | 要 | 各自缓存（`~/.cache`、`~/.npm`）——**未单独放行**：读由 `(allow file-read*)` 覆盖，写落 TMPDIR | — |
| Chromium | 本机 | `$TMPDIR`（已放行） | 0083 的 unix socket 放行（SingletonSocket） |

迁移：`scripts/migrate-ext-state.mjs`（`~/.agent-reach` → `state/ext/agent-reach/.agent-reach`，**默认 dry-run**，源目录不删）。

## 已知限制

- Agent 侧跑 `log show` / `log stream` → 被拒（"Cannot run while sandboxed"）
- ~~Chromium 在沙箱内启动 → SIGSEGV~~ **已修（0006/0007/0083）**：ESSENTIALS 补 iokit-open / mach-register / ipc-posix-shm 等（`profile.ts` ESSENTIALS），unix socket 放行（TMPDIR 限定）解决 ProcessSingleton；headless_shell 也不再 SEGV（0083 实测）

## 参考实现

- `~/.lifeos/reference/sandbox-runtime/src/sandbox/macos-sandbox-utils.ts`（Anthropic srt）
- 允许项按需追加：`allowMachLookup`（前缀通配 `:540-547`）、`allowAppleEvents`、`enableWeakerNetworkIsolation`
