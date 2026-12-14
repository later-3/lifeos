# 房间 E2E 规范（room-e2e）

> 角色：e2e-tester　类型：规范　状态：**现行**（2026-12-15 提升自 Task 0009 试用版 + Task 0010 第二使用者验证增量；合并正文见证两 Task 的 cases/ 与 05-收尾）
> 适用：本仓房间（rooms）相关 E2E 脚本的编写与维护；脚本本体 `scripts/e2e/room-r1.mjs`、`room-r2.mjs`、`room-r2-agent.mjs`、`lib/room-env.mjs`、`lib/room-flow.mjs`。

## 环境骨架（必须）

- **必须** 房间类 E2E 的环境三件（dev-port claim / 临时 home / dev-supervisor）只用 `scripts/e2e/lib/room-env.mjs`，不得复制第二份；`agentKey` 必传且 taskId 不得共用（r1=0008、r2=0009、r2-agent=0010——键不同才可并行）。
- **必须** 改 `room-env.mjs` 后回归其全部消费者（`pnpm e2e:room` + `pnpm e2e:r2` [+ `pnpm e2e:r2-agent`]）——只跑一条等于没验另一半影响面。
- **必须** boot 前过 **dist 新鲜度闸**：`frontend/dist/index.html` 不存在或早于 `frontend/src` 最新 mtime → fail fast，报错带可复制命令（`cd frontend && pnpm build`）。不许静默测旧前端（C-0009-4：旧 dist 让整套 E2E 测历史版本，假红直指产品）；不自动 build（build 藏进测试会掩盖"谁负责构建"）。
- **应该** 新工作区首跑前主动 build（`cd frontend && pnpm build`，约 5s）——首次必被闸拦下，属预期。
- **应该** 房间消息 DOM 断言用 lib 的 `roomTimelineDom` / `guestTimelineDom`（两侧行同形：data-seq + data-author-type）；乐观条目不是权威行，只认权威 testid。

## 步骤框架与流程件（必须）

- **必须** 步骤用 `makeRunner`/`runStep`（断言名 + 耗时 + 单步预算 + 失败现场快照 + 后端死亡看门狗标注）；失败信息自带「本步用时/上限」。
- **必须** 跨脚本复用的 UI 流程（建房/生成链接/注册进房/发言）走 `lib/room-flow.mjs`，不复制；流程件的坐标依据（testid path:line）记在 0010 的 02-design.md 与各文件头。

## 按身份拆脚本（应该）

- **应该** 零真模型回合的 UI 链与含模型回合的链路拆两条入口（r2 / r2-agent）——失败可归因：模型慢不连累 UI 链；模型预算自足不常态化贴边；代价是多一条入口 + 流程件抽取。
- **反转条件**：出现"必须跨 UI 链与模型链同房间"的验收（如回合运行中移出成员）再合回。

## 断言口径（必须）

- **必须** 状态码/计数矩阵的每个期望值带源码行号；实现改契约 → 矩阵先红是**想要的敏感度**（实例：0010 条 6 十端点矩阵——列表 200+过滤、:id 资源路由 404 反探测、owner-only 403，逐端点分别成立，不得混成"非 2xx"）。
- **必须** 写 delta/计数断言前，注释列明「基线包含什么、不包含什么」再定期望值（C-0009-1：下游总量断言不同步上游新增 = 死断言；C-0010-3：基线不含自己刚发的回合）。
- **必须** 修改某步产出时回查同文件后续步骤的计数断言；测试报告与提交注明**模式口径**（API/--ui/哪个脚本）——「7/0/0」不带口径无法复核。
- **必须** 模型回合数进报告（`modelRounds` 字段），预算按"含真模型回合的步骤单列大预算"给（0010：条 2=50s、条 3=115s）。

## 身份与隔离（应该）

- **应该** 多身份用多个 `browser.newContext()`（独立 cookie jar，同 origin 天然隔离）；先核对服务端身份优先级（src/identity.ts pickPrincipal：user cookie > guest cookie > loopback 匿名），确认新身份不被 loopback 兜底吃掉；此类"整套 E2E 成立的前提"在反串讲交派活方双盲核对。
- **应该** 访客身份的 API 断言用 Playwright 取出的 cookie 显式带 `lifeos_guest` 头（脚本侧裸 fetch 是 loopback 房主身份）。

## 弹层纪律（必须，C-0010-4）

- **必须** 每个打开的 Modal/抽屉/确认框就地关闭（Esc——overlay.tsx:59 支持——+ pollUntil 验证真关闭），不留到下一步撞覆盖层；
- **必须** 重名按钮（行内 + 确认框同文案）用 `.last()`（确认框后挂载）或容器限定，注释写明依据；
- **必须** 点击被挡时报错带覆盖层诊断（role=dialog/testid/visible 枚举 + 截图），不盲猜重试。

## 预期 4xx 的白名单（必须，C-0009-3 + 0010 实例）

- **必须** 白名单窄匹配三要素：**窗口范围** + **请求特征**（URL 后缀 + 状态码）+ **上限**（超上限照样红）；
- **必须** 每条带 path:line 依据（产品自证"这是设计行为"的位置；已知两例：未登录探测 GET /api/guest/me → 401，frontend/src/principal.ts:13——实测每次门户进入发 2 次（App resolvePrincipal + Portal resolve），上限按 实测×1.5 取整；已撤码门户探测 GET /api/guest/invite/<code> → 401，src/guest/routes.ts:84-85）；
- **必须不** 按「某窗口的 4xx 全放行」模糊豁免。

## 产品缺陷的处置三步法（应该）

- **应该** 取证（截图 + 源码行号链）→ 报备（回执带修复选项与推荐）→ workaround 显式标注（脚本注释写「修复后应删除」）。E2E 的职责是把缺陷暴露成证据，不绕过去装绿；**降级通过不做**，临时绕过标 SKIP。
- **应该** 缺陷修复合入后：删 workaround、复跑全消费者、（若规范经两使用者验证）同一次提交提升本规范——不夹带产品改动。

## 历史与出处

- 0009（骨架/双上下文/环境拆分/白名单原型）：`~/.lifeos/agents/e2e-tester/.../0009-*/specs/room-e2e.md`
- 0010（七条验收/矩阵/弹层/算术自检/产品缺陷三步法）：`~/.lifeos/agents/e2e-tester/.../0010-*/specs/room-e2e-0010.md`
- 本文件为两者合并正文（提升动作：移动正文，原处留指针）。
