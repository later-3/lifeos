# 参考项目登记（本项目用哪些参考、在哪、什么版本、给哪个面用）

> 角色：项目知识（登记层）　状态：**现行（2026-12-02 建立，Task 0007）**
>
> 这份文件回答四件事：**参考哪些项目 · 路径在哪 · 每个是什么版本 · 参考它的哪个面。**
> 它不回答「借什么、不借什么」——那是同目录 `baseline.md`（判断层）。
> 下面这张表由 `pnpm reference:check` 生成与校验，**不要手工改 commit / 日期**。

## 怎么用

1. 要参考某个项目：先在本表按「面」找，或 `grep` 场景关键词到 `baseline.md`；
2. 要引用行号：写 `名字 @ commit` + **仓内相对路径**，例：`gitea @ 8848843 templates/repo/home_sidebar_top.tmpl:15-35`；
3. 要读某个 commit 的某个文件：`git -C ~/.lifeos/reference/<name> show <commit>:<path>`，**不要 checkout**；
4. 引用一个**没登记**的项目 = 缺陷：先在下面补行（或让 `pnpm reference:check` 报错），再写引用；
5. 不在本表的路径（如 `~/Code/pi-web` 这类产品/部署仓）**不得**当参考来源。

## 唯一参考根：`~/.lifeos/reference/`

- 整目录 gitignored，**可整删重拉**；不可重建的东西（凭据、部署状态、工作仓）不放这里。
- 目录名 = 上游 repo 名（小写、连字符；大写保留上游原样）。
- 「形态」两档：`只读源码` 要求 HEAD == 登记 commit 且 tracked 干净；`只读资料（无 git）` 需在备注说明来源。
- 要「跑起来看效果」时在**副本内**装依赖：构建产物与依赖会进入 gitignored 目录，不影响版本判定；
  但**不得**改 tracked 文件——要改就在自己的仓库里改。

## 登记表

| 名字 | 面 | 分支 | commit | 日期 | 形态 | remote | 备注 |
|---|---|---|---|---|---|---|---|
| **a2a** | 文档素材 | `—` | `—` | — | 只读资料（无 git） | — | 无 git：是协议文档（`a2a.proto` / `specification.md`），不是仓库。 |
| **affine** | 前端 | `canary` | `ef401b2` | 2026-11-06 | 只读源码（浅克隆） | https://github.com/toeverything/AFFiNE | — |
| **ai-chatbot** | 前端 | `main` | `c2f8235` | 2026-07-08 | 只读源码（浅克隆） | https://github.com/vercel/ai-chatbot | — |
| **awesome-resume** | 文档素材 | `master` | `2c66ade` | 2025-09-23 | 只读源码（浅克隆） | https://github.com/resumejob/awesome-resume | — |
| **awesome-resume-for-chinese** | 文档素材 | `master` | `79e339a` | 2026-10-19 | 只读源码（浅克隆） | https://github.com/dyweb/awesome-resume-for-chinese | — |
| **BMAD-METHOD-v4.44.3** | 方法论 | `HEAD` | `4c4f6dc` | 2025-10-29 | 只读源码 | https://github.com/bmad-code-org/BMAD-METHOD | — |
| **butterfly** | 前端·文档素材 | `dev` | `ebfe9f4` | 2026-11-12 | 只读源码（浅克隆） | https://github.com/jerryc127/hexo-theme-butterfly | — |
| **cal.com** | 前端 | `main` | `ef7954d` | 2026-11-11 | 只读源码（浅克隆） | https://github.com/calcom/cal.com | 浅克隆，且只含仓库主体；同 remote 的残缺克隆（calcom）已移出。 |
| **chatwoot** | （未纳基线） | `develop` | `2a1dd48` | 2026-07-23 | 只读源码（浅克隆） | https://github.com/chatwoot/chatwoot | — |
| **clowder-ai** | 后端架构 | `main` | `50ea591` | 2026-12-25 | 只读源码（部分克隆） | https://github.com/zts212653/clowder-ai | 部分克隆（`--filter=blob:none`）+ sparse：`internal/relay/` + `cmd/clowder/` + `docs/`；= 线上实例 v2.1.0-46-g50ea591176 的 commit（ADR 020/021/024：跨机好友 / 无主 E2EE 群 / 社交广场）。 |
| **danielmiessler-LifeOS** | 方法论 | `main` | `d1d6240` | 2026-07-23 | 只读源码（浅克隆） | https://github.com/danielmiessler/LifeOS | — |
| **dicebear** | 文档素材 | `10.x` | `550f603` | 2026-07-22 | 只读源码（浅克隆） | https://github.com/dicebear/dicebear | — |
| **DiPlay** | （未归类） | `main` | `615b32c` | 2026-10-28 | 只读源码（浅克隆） | https://github.com/shihabal3amri/DiPlay | — |
| **Diplay-for-Lynk-Co-09-PHEV** | （未归类） | `main` | `025a4c8` | 2026-11-09 | 只读源码（浅克隆） | https://github.com/chenkaijia113/Diplay-for-Lynk-Co-09-PHEV | — |
| **dyad** | 方法论 | `main` | `fc49db5` | 2026-07-22 | 只读源码（浅克隆） | https://github.com/dyad-sh/dyad | — |
| **element** | 前端 | `develop` | `f0211b9` | 2026-11-06 | 只读源码（浅克隆） | https://github.com/element-hq/element-web | — |
| **embedded-interview** | （未归类） | `main` | `6d08312` | 2026-07-29 | 只读源码（浅克隆） | https://github.com/Sering-Hong/embedded-interview | — |
| **embedded-notes** | （未归类） | `master` | `cdfbc5a` | 2022-12-09 | 只读源码（浅克隆） | https://github.com/xiaowenxia/embedded-notes | — |
| **EmbeddedSoftwareLearn** | （未归类） | `main` | `218bff6` | 2025-06-28 | 只读源码（浅克隆） | https://github.com/0voice/EmbeddedSoftwareLearn | — |
| **EmbedSummary** | （未归类） | `master` | `416d787` | 2022-05-23 | 只读源码（浅克隆） | https://github.com/zhengnianli/EmbedSummary | — |
| **gitea** | 前端·后端架构·测试 | `main` | `8848843` | 2026-11-07 | 只读源码（浅克隆） | https://github.com/go-gitea/gitea | — |
| **hermes-agent** | 方法论 | `main` | `af250d8` | 2026-07-13 | 只读源码（浅克隆） | https://github.com/NousResearch/hermes-agent | — |
| **koharu** | 前端·文档素材 | `main` | `329ce55` | 2026-10-10 | 只读源码 | https://github.com/cosZone/astro-koharu | 完整克隆（非浅）。 |
| **linear** | 前端 | `master` | `9ba7b29` | 2026-11-04 | 只读源码（浅克隆） | https://github.com/linear/linear | — |
| **livecodes** | 前端 | `develop` | `cd22738` | 2026-07-18 | 只读源码（浅克隆） | https://github.com/live-codes/livecodes | — |
| **lobe-chat** | 前端·后端架构 | `canary` | `867a15a` | 2026-11-07 | 只读源码 | https://github.com/lobehub/lobe-chat | — |
| **LibreChat** | 前端·后端架构 | `main` | `f4154b6` | 2026-10-31 | 只读源码 | https://github.com/danny-avila/LibreChat | EXTERNAL:~/Code/opc-os/LibreChat ；opc-os 的工作区，勿动、勿搬`8e5ef1f` 是 2026-07-16 行号基线，两版内容一致性未比对，引用行号以自己核对的那版为准 |
| **hoppscotch** | 前端 | — | — | — | **未拉取** | https://github.com/hoppscotch/hoppscotch | `layout-model.md` 引用 `@55908a7`（当时在线核对，无本地副本）；要再引用行号先拉副本 |
| **novu** | 前端 | — | — | — | **未拉取** | https://github.com/novuhq/novu | `layout-model.md` 引用 `@46ff54b`（当时在线核对，无本地副本）；要再引用行号先拉副本 |
| **Astryx** | 前端 | — | — | — | **无本地源码** | — | 按 npx @astryxdesign/cli 读包内文档（v0.7.15，2026-11-13）；引用时注明"包内文档，非源码" |
| **ZCode** | 前端 | — | — | — | **闭源观察** | https://github.com/zai-org/ZCode | 从 app.asar 读出的投影函数，不是源码；引用必须标「闭源观察」 |
| **deepseek-harness-chat** | 后端架构 | `codex/chat-trajectory-location-rc6` | `ac6806c` | 2026-08-25 | 工作仓（非只读） | https://github.com/later-3/deepseek-harness-chat | EXTERNAL:~/Code/deepseek-harness-chat 我们自己的 fork——引用必须标「我们自己的定制」，不得作上游依据；基线引的 worktree 在 `~/Code/deepseek-harness-chat-trajectory` |
| **dify** | 访客访问·后端架构·前端 | `main` | `9949cc6c` | 2026-12-09 | 只读源码（浅克隆） | https://github.com/langgenius/dify | 浅克隆 19,217 files；场景一参考。 |
| **lobehub** | 前端·测试 | `canary` | `39c1814` | 2026-11-07 | 只读源码（浅克隆） | https://github.com/lobehub/lobehub | 浅克隆。`@lobehub/ui` 的源码不在仓内（是 npm 依赖），要读它的 Markdown 样式需另拉包。 |
| **logo-design-skill** | 文档素材 | `main` | `e9eaddc` | 2026-11-13 | 只读源码（浅克隆） | https://github.com/kaankiziltug/logo-design-skill | — |
| **LynkCo-DiPlay** | （未归类） | `main` | `07075fd` | 2026-10-09 | 只读源码（浅克隆） | https://github.com/soBigRice/LynkCo-DiPlay | — |
| **mattermost** | 后端架构 | `master` | `8b2fb37` | 2026-10-27 | 只读源码（浅克隆） | https://github.com/mattermost/mattermost | — |
| **memos** | 前端·后端架构 | `main` | `ce572cc` | 2026-11-18 | 只读源码（浅克隆） | https://github.com/usememos/memos | — |
| **misskey** | 前端 | `develop` | `4ff2edf` | 2026-11-06 | 只读源码（浅克隆） | https://github.com/misskey-dev/misskey | — |
| **nanoclaw** | 方法论 | `HEAD` | `0c0f4c2` | 2026-07-09 | 只读源码 | https://github.com/nanocoai/nanoclaw | — |
| **oh-my-pi** | 后端架构 | `main` | `0a7b644` | 2026-12-10 | 只读源码（部分克隆：blobless + sparse） | https://github.com/can1357/oh-my-pi | Pi 生态的另一分支：README 自述是 `badlogic/pi-mono` 的 fork（omp.sh）。工作树只含 `packages/ crates/ docs/ sdk/ scripts/` 与根文件，**不含** `site/ assets/ python/ infra/ nix/ .github/`；blob 按需取，读未检出的路径需网络（`git -C … show HEAD:<path>` 会触发 fetch）。 |
| **open-design** | 后端架构 | `main` | `034c389` | 2026-07-22 | 只读源码（浅克隆） | https://github.com/nexu-io/open-design | — |
| **open-webui** | 前端 | `main` | `c38885a` | 2026-11-03 | 只读源码（浅克隆） | https://github.com/open-webui/open-webui | — |
| **opencode** | 后端架构·测试 | `dev` | `6a89e9f` | 2026-11-07 | 只读源码 | https://github.com/sst/opencode | — |
| **OpenOPC** | 方法论 | `main` | `4bc18dc` | 2026-07-13 | 只读源码（浅克隆） | https://github.com/HKUDS/OpenOPC | — |
| **openpi** | 后端架构 | `main` | `2c8e43d` | 2026-11-01 | 只读源码（浅克隆） | https://github.com/heyhuynhgiabuu/openpi | — |
| **opensandbox** | 方法论 | `main` | `b4011b3` | 2026-07-22 | 只读源码（浅克隆） | https://github.com/opensandbox-group/OpenSandbox | — |
| **orca** | 前端·后端架构 | `main` | `31cfcb6` | 2026-12-10 | 只读源码（部分克隆：blobless + sparse） | https://github.com/stablyai/orca | Electron agent IDE（桌面 + 移动 + 远程 runtime）；README 的 Supported Agents 里同时列 Pi 与 oh-my-pi。工作树只含 `src/ docs/ tests/ skills/ skill-guides/ mobile/ cloud/ config/ examples/` 与根文件，**不含** `resources/ native/ Casks/ .github/`；blob 按需取，读未检出的路径需网络。 |
| **outline** | 前端 | `main` | `f70428c` | 2026-11-06 | 只读源码（浅克隆） | https://github.com/outline/outline | — |
| **pi** | 后端架构 | `main` | `0de2a50` | 2026-11-26 | 只读源码（浅克隆） | https://github.com/earendil-works/pi | 上游 earendil-works/pi。**运行时用的是 npm 依赖** `@earendil-works/pi-*@1.6.0`（在 node_modules），这份是读源码用。 |
| **pi-bot** | 后端架构 | `main` | `f4b8f89` | 2026-11-26 | 只读源码（浅克隆） | https://github.com/w01fb0ss/PiBot | — |
| **pi-desktop** | 前端·测试 | `main` | `c2042ae` | 2026-11-26 | 只读源码（浅克隆） | https://github.com/vastsa/PI-Desktop | 浅克隆。基线引用的 `62532ce` 不在本仓，需 `git fetch --depth 1 origin 62532ce` 才能核行号。 |
| **pi-web** | 前端·后端架构·测试 | `main` | `7e9d663` | 2026-11-26 | 只读源码（浅克隆） | https://github.com/agegr/pi-web | 上游 `agegr/pi-web` 的只读镜像。基线里的 `f130910` 行号需 `git show f130910:<path>` 复核（本副本 HEAD 7e9d663）。 |
| **pipecat** | 方法论 | `main` | `cc740d7` | 2026-07-23 | 只读源码（浅克隆） | https://github.com/pipecat-ai/pipecat | — |
| **plane** | 前端·后端架构 | `preview` | `9cefae8` | 2026-11-12 | 只读源码（浅克隆） | https://github.com/makeplane/plane | 浅克隆。检出在 `preview` 分支（不是 main）；本仓保留 9cefae8（被基线引用），旧的 618d0eb 已移入 superseded。 |
| **QwenPaw** | 方法论 | `main` | `2134427` | 2026-07-13 | 只读源码（浅克隆） | https://github.com/agentscope-ai/QwenPaw | — |
| **radix-primitives** | 前端 | `main` | `3a6714c` | 2026-07-22 | 只读源码（浅克隆） | https://github.com/radix-ui/primitives | — |
| **react-hn** | 前端 | `classic` | `7c5a780` | 2020-05-19 | 只读源码（浅克隆） | https://github.com/insin/react-hn | — |
| **reactive-resume** | 文档素材 | `main` | `40b4bb4` | 2026-11-01 | 只读源码（浅克隆） | https://github.com/reactive-resume/reactive-resume | — |
| **rendercv** | 文档素材 | `main` | `1d4b87b` | 2026-03-25 | 只读源码（浅克隆） | https://github.com/rendercv/rendercv | — |
| **rive-wasm** | 方法论 | `master` | `353e667` | 2026-07-24 | 只读源码（浅克隆） | https://github.com/rive-app/rive-wasm | — |
| **Rocket.Chat** | 后端架构·测试 | `develop` | `034260e` | 2026-10-27 | 只读源码（浅克隆） | https://github.com/RocketChat/Rocket.Chat | — |
| **sandbox-runtime** | 方法论 | `main` | `aa9f6f3` | 2026-07-22 | 只读源码（浅克隆） | https://github.com/anthropic-experimental/sandbox-runtime | — |
| **sherpa-onnx** | 方法论 | `master` | `a6ebe74` | 2026-07-23 | 只读源码（浅克隆） | https://github.com/k2-fsa/sherpa-onnx | — |
| **signal** | 前端 | `main` | `5d1bbb7` | 2026-11-05 | 只读源码（浅克隆） | https://github.com/signalapp/Signal-Desktop | — |
| **simple-icons** | 前端·文档素材 | `develop` | `17cd4ee` | 2026-11-16 | 只读源码（浅克隆） | https://github.com/simple-icons/simple-icons | — |
| **surfsense** | 方法论 | `main` | `1ae927a` | 2026-07-08 | 只读源码（浅克隆） | https://github.com/MODSetter/SurfSense | — |
| **tabler-icons** | 前端·文档素材 | — | — | — | **未拉取**（2026-12-02 代理失效，clone 失败；需要时 `git clone --depth 1 https://github.com/tabler/tabler-icons` 后补本行） | https://github.com/tabler/tabler-icons | 我们用 @tabler/icons-react（npm），源码仓只在查图标源时需要 |
| **tailwind-typography** | 前端·文档素材 | `main` | `e3714a3` | 2026-06-08 | 只读源码（浅克隆） | https://github.com/tailwindlabs/tailwindcss-typography | — |
| **twenty** | 前端·后端架构·测试 | `main` | `d539d31` | 2026-11-07 | 只读源码（浅克隆） | https://github.com/twentyhq/twenty | — |
| **vikunja** | 前端·后端架构 | `main` | `ff9bf7d` | 2026-11-19 | 只读源码（浅克隆） | https://github.com/go-vikunja/vikunja | — |
| **vscode** | 前端 | `main` | `1745a4a` | 2026-11-07 | 只读源码（浅克隆） | https://github.com/microsoft/vscode | — |
| **workflow-examples** | 方法论 | `main` | `96a2b53` | 2026-06-09 | 只读源码 | https://github.com/vercel/workflow-examples | — |
| **zeroclaw** | 方法论 | `master` | `42fa197` | 2026-07-12 | 只读源码（浅克隆） | https://github.com/zeroclaw-labs/zeroclaw | — |
| **zulip** | 后端架构 | `main` | `3e9bc1e` | 2026-10-27 | 只读源码（浅克隆） | https://github.com/zulip/zulip | — |

共 73 项（口径：`pnpm reference:check` 解析到的登记行数；旧值 65 已过期，2026-12-10 按脚本输出校正）。

## 按面看（先找面，再找项目）

- **前端**：affine、ai-chatbot、butterfly、cal.com、element、gitea、koharu、linear、livecodes、lobe-chat、lobehub、memos、misskey、open-webui、orca、outline、pi-desktop、pi-web、plane、radix-primitives、react-hn、signal、simple-icons、tabler-icons、tailwind-typography、twenty、vikunja、vscode
- **后端架构**：gitea、lobe-chat、mattermost、memos、oh-my-pi、open-design、opencode、openpi、orca、pi、pi-bot、pi-web、plane、Rocket.Chat、twenty、vikunja、zulip
- **测试**：gitea、lobehub、opencode、pi-desktop、pi-web、Rocket.Chat、twenty
- **文档素材**：a2a、awesome-resume、awesome-resume-for-chinese、butterfly、dicebear、koharu、logo-design-skill、reactive-resume、rendercv、simple-icons、tabler-icons、tailwind-typography
- **方法论**：BMAD-METHOD-v4.44.3、danielmiessler-LifeOS、dyad、hermes-agent、nanoclaw、OpenOPC、opensandbox、pipecat、QwenPaw、rive-wasm、sandbox-runtime、sherpa-onnx、surfsense、workflow-examples、zeroclaw
- **（未纳基线）**：chatwoot
- **（未归类）**：DiPlay、Diplay-for-Lynk-Co-09-PHEV、embedded-interview、embedded-notes、EmbeddedSoftwareLearn、EmbedSummary、LynkCo-DiPlay

## 增删改的流程

```bash
# 新增：clone 到唯一根（浅克隆够用，省磁盘）
git clone --depth 1 <repo-url> ~/.lifeos/reference/<name>
# 更新：只改登记表里的 commit / 分支 / 日期三格，再跑体检
pnpm reference:check
# 删除：先 grep 全仓确认没引用，再删目录 + 删这一行
```

**例外**：`~/Code/pi-web`、`~/Code/opc-os/*` 这类**产品仓 / 别人的工作区**不属于参考体系，
即使它们也开源源码，也不登记、不引用（参考只用本表里的只读副本）。
