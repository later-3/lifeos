# vpn-run · 按需启动 VPN 执行一条命令

> 角色：共享工具（所有 Agent 可用）　状态：**现行**（2026-12-09）
> 归属：共享 workspace `projects/workspace/tools/vpn-run/`
> 平台：macOS；依赖已安装的 **Clash Verge**（`/Applications/Clash Verge.app`）。

## 背景与目的

Agent 偶尔需要访问 GitHub（clone / fetch / 查 API），但 VPN 平时是关的。
手动打开 Clash、等端口、跑命令、再关掉，既慢又容易忘关；更糟的是**误杀用户正在用的 VPN**。

这个工具把这件事做成一条命令：**按需启动 Clash → 只给子进程设代理 → 执行 → 只退出自己启动的 Clash**。
它**不修改系统代理**，也不动用户已经在用的 Clash 或其他 VPN。

## 里面有什么

| 文件 | 是什么 |
|---|---|
| `vpn-run.mjs` | 实现（Node 24，零依赖） |
| `AGENTS.md` | 本说明 |

## 什么时候读 / 用

- `git clone` / `git fetch` / `curl` 需要走 VPN，而 Clash 没开；
- clone 报 `Failed to connect to github.com port 443` / 代理 `127.0.0.1:xxxx` 拒绝连接；
- 你想“跑完就恢复”，不想改变系统代理设置。

## 怎么用

```bash
TOOL=~/.lifeos/projects/workspace/tools/vpn-run/vpn-run.mjs

# 只检查（会按需启动，然后退出）
node "$TOOL" --check

# 跑一条命令（默认代理 127.0.0.1:7898；命令放在 -- 之后）
node "$TOOL" -- git clone --depth 1 https://github.com/langgenius/dify.git /tmp/dify

# 跑完保留 Clash（连续多条命令时用）
node "$TOOL" --keep -- curl -sI https://api.github.com

# 只看计划，不启动/不执行
node "$TOOL" --dry-run -- git ls-remote https://github.com/langgenius/dify.git
```

| 选项 | 默认 | 说明 |
|---|---|---|
| `--proxy <url>` | `http://127.0.0.1:7898` | Clash Verge 内核默认端口；不是系统代理的 7890 |
| `--app <name>` | `Clash Verge` | 应用名；`/Applications/<name>.app` |
| `--start-timeout <ms>` | `20000` | 等端口就绪 |
| `--keep` | 关 | 本次启动的 Clash 不退出 |
| `--force-stop` | 关 | `quit` 超时后强杀（最后手段；只杀 Clash） |
| `--check` | 关 | 只检查/启动，不执行命令 |
| `--dry-run` | 关 | 只打印计划 |
| `--help` | — | 帮助 |

**退出码**：命令的退出码；环境错误 `2`；`--check` 成功 `0`。

## 副作用与安全（必须知道）

- **不改系统代理**：只给子进程设 `HTTP_PROXY/HTTPS_PROXY/ALL_PROXY`（大小写各一套）；命令结束即失效。
- **只退出自己启动的 Clash**：如果 Clash 本来就在运行，工具只使用、不退出。
- **端口所有者校验**：端口被非 Clash 进程占用（例如另一个 VPN 的 7890）→ **直接失败**，不猜、不抢。
- **不杀其他 VPN**：`--force-stop` 只匹配 `Clash Verge` / `verge-mihomo`；不碰 iKuuu/OpenVPN/WireGuard。
- **不打印凭据**：工具只打印代理地址、命令、退出码；不读模型/API key。
- **失败即停**：应用没装、端口不通、`osascript` 退出失败——都会给出可行动的报错，不静默继续。

## 排障

| 现象 | 原因 / 做法 |
|---|---|
| `找不到 /Applications/Clash Verge.app` | 未安装或用 `--app` 指定 |
| `端口 7898 被非 Clash 进程占用` | 用 `--proxy` 指向 Clash 的端口；不要用 7890 的另一个 VPN |
| 等到超时仍无端口 | 打开 Clash，检查“混合端口/内核”设置；或用 `--proxy` |
| `quit` 后端口仍在 | 可能还有另一个 Clash 实例；加 `--force-stop`（确认不是用户正在用的） |
| `osascript` 被拒绝 | 系统“自动化”权限；手动退出一次 Clash，或在系统设置里允许 |

## 道（为什么不图省事）

- **正确性优先于效率**：不确定端口是谁的，就失败；不“先试试”；
- **不改系统状态**：只改子进程环境，跑完即恢复；用户不用收拾残留；
- **不越权**：不杀用户已在用的 VPN；不 `sudo`；不写系统代理；
- **可回退**：`--dry-run` / `--check` 先看；`--keep` 明确保留；
- **术有边界**：只支持 macOS + Clash Verge；其他系统/VPN 不假装支持。

## 已知边界

- 只验证过 macOS + Clash Verge（内核 `verge-mihomo`，默认 7898）。
- 不负责“全局代理/系统代理”切换；需要全局代理请手动开 Clash。
- 不处理证书/企业代理；只设 HTTP 代理环境变量。
- `--force-stop` 是最后手段；可能影响同机其他 Clash 使用者的会话。
