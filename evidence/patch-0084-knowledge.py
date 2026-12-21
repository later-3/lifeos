#!/usr/bin/env python3
# 0084：knowledge/architecture/sandbox.md 追加「外部工具在沙箱里」一节 + 更新已知限制
from pathlib import Path

p = Path(".lifeos/projects/lifeos/knowledge/architecture/sandbox.md")
s = p.read_text()

section = '''## 外部工具在沙箱里（Task 0084，2026-12-20 用户拍板）

**网络默认放开**：`config/sandbox.json` 缺省 = `{network:"allow"}`（文件不存在 / 坏 JSON / 值不认识都算缺省）；
只有显式 `{"network":"deny"}` 才关。guest 与 none 永远只有 loopback（`profile.ts` 的 `!guestLike` 不动）。
启动打一条 info（`main.ts`）让"现在开没开"可查。

**状态目录统一在 Life OS 下**：外部工具的 `HOME` 重定向到 `~/.lifeos/state/ext/<name>/`，
沙箱通过 `PATH_RULES` 的 `ext-state`（`state/ext/**`，owner/agent `rw`，guest/none `none`）放行，
并在 `writeAllowPaths` 里显式加入（写是 allow-only，只"不 deny"不够）。
**这是第一条对 agent 开放写的家目录路径**——`state/` 其余部分对 agent 仍是 `none`（具体度更高，不放宽邻居）。

| 工具 | 出网 | 状态目录（HOME） | 落法 |
|---|---|---|---|
| agent-reach | 要 | `~/.lifeos/state/ext/agent-reach`（其 `CONFIG_DIR = HOME/.agent-reach`） | 调它的进程设 `HOME=…` |
| gh | 要 | `~/.lifeos/state/ext/gh` | 同上（或 `GH_CONFIG_DIR`） |
| yt-dlp | 要 | `~/.lifeos/state/ext/yt-dlp` | 同上 |
| pnpm / git | 要 | 各自缓存（`~/.cache`、`~/.npm`）——**未单独放行**：读由 `(allow file-read*)` 覆盖，写落 TMPDIR | — |
| Chromium | 本机 | `$TMPDIR`（已放行） | 0083 的 unix socket 放行（SingletonSocket） |

迁移：`scripts/migrate-ext-state.mjs`（`~/.agent-reach` → `state/ext/agent-reach/.agent-reach`，**默认 dry-run**，源目录不删）。

## 已知限制
'''

s = s.replace("## 已知限制\n", section, 1)
s = s.replace(
    "- Chromium 在沙箱内启动 → SIGSEGV（缺 mach/JIT 允许项；srt 通过 allowMachLookup 前缀通配解决，我们尚未加）",
    "- ~~Chromium 在沙箱内启动 → SIGSEGV~~ **已修（0006/0007/0083）**：ESSENTIALS 补 iokit-open / mach-register / ipc-posix-shm 等（`profile.ts` ESSENTIALS），"
    "unix socket 放行（TMPDIR 限定）解决 ProcessSingleton；headless_shell 也不再 SEGV（0083 实测）",
)
p.write_text(s)
print("knowledge updated")
