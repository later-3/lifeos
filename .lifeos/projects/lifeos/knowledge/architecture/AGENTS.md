# knowledge/architecture/

系统事实：组件、数据流、边界、实现位置。按主题一份文档。

| 文档 | 内容 |
|---|---|
| `agent.md` | Agent 的结构与配置（§4 会话：`SessionRow` 行对象字段与来源、四态唯一实现、`/tasks` 一次分组） |
| `agent-memory.md` | 记忆体系 |
| `conversation.md` | 会话与回合（§13b `row` 补丁事件：发送规则、为什么合并成最后一次状态） |
| `browser-capability.md` | **浏览器能力**：两个工具（Playwright core 脚本 / agent-browser 眼睛）、场景归属表、端口守卫、依赖归仓库、**七个坑** |
| `directory-structure.md` | 家目录结构 |
| `home-audit.md` | 家目录审计与清理（home-audit / home-clean）：判据契约、`--json` 形状、tmp 按日期子目录老化（C3） |
| `vite-hash-path.md` | **Task worktree 目录名含 `#` 时 Vite dev/build 全挂**（0031 实测）：现象、为什么软链绕不过、rsync 无#副本跑的正确做法 |
| `guest-access.md` | **访客访问（场景一 M1）**：邀请码/访客用户/token/登录码/限流/审计的事实、HTTP 面、已知边界 |
| `foundation.md` | 技术底座（含 §11 出站 HTTP 与代理：为什么必须装 undici dispatcher、`NODE_USE_ENV_PROXY` 为什么不够） |
| `authorization.md` | **授权（D2）**：grants 表、`canSee` 与四份 policy、工具按角色（取代临时全开）、四个列表接口的过滤、会话归属 |
| `identity.md` | **身份（D1）**：四种 principal、`/api` 白名单、`config/auth.json`、`users`/`user_sessions` 两张表、中间件位置、行为变化 |
| `identifiers.md` | 实体 id 规则（url 类 ASCII / fs 类可读名；不再静默生成随机 id） |
| `remote-access.md` | 跨设备访问 |
| `schedules.md` | **定时模块数据层（`src/schedules.ts`）**：落盘位置、`Schedule`/`Run` 形状、Map 单写入口、时间语义（DST 三用例、`every` 锚点）、fold/推导、给 T3/T4 的边界 |
| `review-mode.md` | **检视模式**：检视对象（worktree + Task 文档）在哪、模块分层、diff 两条基线、评论数据模型与四条规则、界面结构、Pi 工具、与相邻机制的关系 |
| `session-list-rendering.md` | 会话列表的渲染规模：实测规模/成本、折叠与行级 patch 的目标、**虚拟滚动的计划与触发条件**（当前暂不实施） |
| `session-status.md` | **会话状态：点/数字与它们的来源**（运行·终态·已读三概念、四个显示位置各自唯一来源、状态机为什么不是计数器、六个踩过的坑、怎么用 `pnpm state` 排查） |
| `tasks.md` | Task 生命周期：何时创建默认 Task、绑定链路、界面可见性、失败回滚 |
| `tool-access.md` | **工具权限**：策略表两档、有效集公式、怎么生效（建会话 + 每轮钩子）、授权的三条硬约束、工具内部的第二道闸、边界立场（协作纪律而非安全边界）、怎么重算 |
