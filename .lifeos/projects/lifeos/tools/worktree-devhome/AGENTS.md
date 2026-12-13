# worktree-devhome/

Task 工作区的隔离环境一键预热（优化 #117 · Task 0030）：**建完 Task 到能跑 `test:ui` 之间的那些重复劳动**（装依赖、种家目录、抢端口），一条命令做完，全部幂等。

## 背景与目的

0013 实测：每个 Task 工作区从零开始要 10–15 分钟——worktree 检出不带 `node_modules`（git 不存它），跑前端契约还得手动建 dev home、`dev-port claim`。这三件事每个任务都重复，且容易踩坑（端口被占、家目录没种子 → 环境性红）。

预热分两半：

- **建 Task 时自动软链依赖**（`src/task-worktree.ts` 的 `linkNodeModules`）：主区有 `node_modules` / `frontend/node_modules` 就符号链接进 `repo/`，`pnpm typecheck`/`pnpm test` 开箱即跑。主区没有就不建链（不猜、不下载），原因写进建 Task 回执的 skipped。
- **`pnpm worktree:devhome --task <dir>`**（本目录的 CLI）：claim 一对端口 + 种隔离家目录（install + 2 条带消息会话 + 1 条访客会话）+ 把家目录路径登记进 dev-port。

## 什么时候用

- 前端/接口类 Task 要跑 `test:ui` / `test:layer` / 起实例时：建完 Task 跑一次；
- 只改后端逻辑、跑 `pnpm test` 就够的 Task：软链是自动的，devhome 可不用；
- 收工或实例不用了：`node scripts/dev-port.mjs release --worktree <repo路径>` 释放端口；家目录删掉（`rm -rf ~/.lifeos-dev/<agent>-<project>-<feature>-<NNNN>`）。

## 幂等怎么成立

| 步骤 | 凭据 |
|---|---|
| 软链 | worktree 里已有同目标 symlink → 跳过；已有真实目录 → 不覆盖（那是自己装的） |
| claim | `dev-ports-core.mjs` reuse 同号（同 key 第二次 claim 不换号） |
| install + 会话种子 | `seed-dev-home.mjs --session` 固定 sessionId `5eed0000-…`；外层凭据 `devHome/.devhome-seeded.json` |
| 访客种子 | 邀请码按 note 找回、用户按 (inviteId, username) 找回、会话固定 id、link 先查后插 |
| 池满 | `claimPorts` throw 原样透传，exit 1——不静默换号 |

## 文件

- `scripts/worktree-devhome-core.mjs`：反推归属 + 编排（有测试 `test/worktree-devhome.test.mjs`，副作用全打桩）；
- `scripts/worktree-devhome.mjs`：CLI 薄壳（真实 spawn 与 claim）；
- `scripts/seed-guest-session.mts`：访客种子（走 `createInvite`/`registerGuestUser`/`insertLink` 域函数，不手写 SQL）；
- `src/task-worktree.ts`：`linkNodeModules`（建 Task 即软链，集成断言在 `test/task-worktree.test.mjs` T6c）。

## 坑

- dev-port 登记表永远用**主家目录**（`~/.lifeos/state/dev-ports.json`），跟 `LIFEOS_HOME` 走会各写一份、list 看不到别人（Task 0016 实测）；
- devHome 只认 `~/.lifeos-dev/<agent>-<project>-<feature>-<NNNN>` 形态，写真实家目录被防呆拒绝（两道：脚本自己的 + seed-dev-home 的）；
- 软链只在**建 Task 时**自动建；存量 Task 的 repo 没有链，手动 `ln -s` 或重建工作区。
