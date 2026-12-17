# 可见性测试规范（谁该看到什么）

> 角色：开发规范 · 类型：测试规范 · 状态：**现行**（2026-12-17）
> 归属：项目共享层 `projects/lifeos/specs/frontend-development/`
> 适用：任何改动会让**某类人看到/看不到某个东西**的前端工作——入口、列表分组、权限裁剪、身份可视化（谁的消息在哪一侧）、访客侧。

## 0 本质：可见性是"产品断言"，数据断言证明不了

一次改动可以同时满足下面三条，而用户**仍然找不到功能**：

1. 数据对（接口返回了它）；
2. 逻辑对（纯函数算出了它）；
3. 组件对（给了 props 就渲染对）。

因为**入口、分组、朝向**是**布局与可达性决策**，不在数据链路里：没有任何一层会因为"少放了一个按钮"而报错。
R3 房间私聊就是这个形态（C477）：`GET /api/rooms/:id/sessions` 全对、三轮检视全绿、e2e 12 条全过，
而用户在界面上找不到私聊——**没有一条断言问过"该看到的人看见了没"**。

所以本文只加一个维度：**"谁"**。几何怎么量、选择器怎么取、活性怎么做，仍归
`specs/code/testing/testing.md` 2.15 / 2.17 / 2.33，本文不重写。

**术语边界**（同名不同事，别搞混）：本文的"可见性"= **谁看得到**（身份 × 位置：入口、分组、权限、朝向）；
`specs/code/frontend/code.md:27-33` 里的"可见性规则全类统一"= **悬停/焦点时控件显现**，由 `pnpm test:ui` 守。
两者都要测，但不是同一条规则。

**读者 × 方向**：可见性是 2×3 的矩阵，每一格都要有断言，不是"测了正向"就完事。

| 读者 | 正方向（看得见） | 反方向（看不见） |
|---|---|---|
| 自己（房主 / 会话主人 / 访客本人） | 入口在、点得开、内容在正确分组 | — |
| 同一空间里的其他人（成员 / 另一个用户） | 该共享的共享（公屏、共享列表） | **别人的私聊不出现**（不是"出现但点不动"） |
| 空间外的人（非成员 / 未登录 / 伪造 id） | — | API 403/404 **且** DOM 不渲染；不能靠"灰掉"当隔离 |

## 1 五个维度（每条都要有断言）

| # | 维度 | 一句话判据 | 最少几条断言 |
|---|---|---|---|
| V1 | **入口存在** | 该看到的人，从**默认视图**出发，不滚动、不展开折叠就能点到入口，且点开后目标可达 | 2（入口 + 点开） |
| V2 | **反向** | 不该看到的人：API 拒 **且** DOM 里没有 | 2（API + DOM） |
| V3 | **归属与层级** | 出现在**该在的分组/层级**里，**且**不在不该在的地方（成对） | 2（在 / 不在） |
| V4 | **身份可视化** | 自己的消息靠右、别人的靠左（含房间；按 author 判，不按位置猜） | 2（我 / 别人） |
| V5 | **真实链路** | 至少一条真后端 + 真 DOM 的用例；失败信息指出**哪一侧**看不见 | 1 |

**活性（必须，五个维度共用一条检验）**：每条可见性断言都要问"把实现改坏，它会不会红"（testing 2.15 / 2.4）。
本场景的三种必红变异，写完当场跑一次：

1. **删入口**（不渲染 `room-sessions-entry`）→ V1 必红；
2. **把 `align` 改回 `"start"`**（或改回“全都同一个值”）→ V4 必红；
3. **让 A 的列表多返回 B 的行**（后端裁剪失效）→ V2 必红（行数 `2 ≠ 1`）。

三条里任何一条“怎么改都不红”，说明那条断言是假的——它不是证据。

### V1 入口存在（必须）

- **必须**断言入口**命中数**（`0 = 没测`，testing 2.15）：`count() === 1`，不是 `> 0`——
  `> 0` 会被另一个同类按钮满足（testing 2.15 的"可区分"）。
- **必须**断言**有布局盒且在当前视口内**：`boundingBox()` 宽高 ≥ 命中区下限（本项目 `MIN_HIT = 28`，
  `frontend/test/ui-contract.mjs:50`；用例里可直接写 28 并注明出处，或从门禁文件读常量），
  并且 `box.x >= 0 && box.y >= 0 && box.x + box.width <= viewport.width && box.y + box.height <= viewport.height`
  ——"要滚动才看得到"和"折叠在没人会展开的地方"都不算入口。**不要**用 `isVisible()` 单独交差：
  它对"在视口外"返回 true。
- **必须**断言**点得开**：点击 → 目标容器 `waitFor({ state: "visible" })` → 目标行存在。
  入口在 ≠ 到得了（R3 的入口点了是好的，问题是没人知道它在那儿）。
- **不得**拿 `getByTestId(入口).click()` 当“入口存在”的证明：测试从 testid 起跳，等于**假设用户知道 testid**。
  必须先断言命中数 + 布局盒 + 在首屏内，**再**点——这一个顺序就是 C477 的全部差别。
- **必须**用**可访问名**定位（优先 `getByRole("button", { name: "房间会话列表" })`；用 `getByTestId` 也行，
  但它只是定位手段、**不是存在性证据**——见上一条）；**不**比 class。`aria-label` 与 tooltip 不一致时以 `aria-label` 为准。

```js
// 骨架（房间私聊，R3 的现场）
const entry = page.getByTestId("room-sessions-entry");
check("V1 入口命中数 === 1（0 = 没测）", (await entry.count()) === 1);
const box = await entry.boundingBox();
check("V1 入口在首屏视口内", box !== null && box.x >= 0 && box.y >= 0
  && box.x + box.width <= 1600 && box.y + box.height <= 900, JSON.stringify(box));
await entry.click();
await page.getByTestId("room-sessions-drawer").waitFor({ state: "visible" });
check("V1 私聊行存在", (await page.locator('[data-testid="room-session-sess_dm_1"]').count()) === 1);
```

> 选择器现状（2026-12-17 实核）：房间 `[data-testid="room-sessions-entry"]`（`frontend/src/views/room-view.tsx:412`）、
> 抽屉 `room-sessions-drawer`、行 `room-session-<sessionId>`（`room-sessions-drawer.tsx:62,87`）；
> 访客侧 `guest-room-sessions` / `guest-session-row`。

### V2 不该看到的人看不到（必须，两个方向都测）

- **必须**用**两个身份**跑同一条用例（两个 `browser.newContext()` 各带自己的 cookie；或 owner/guest 两套调用面），
  断言 A 的列表**行数 === A 应有的条数**，且正文**不含 B 的专属标记**（testing 2.15 的"可区分"）。
  `count() > 0` 在这里必然假绿：A 看到 B 的私聊也满足 `> 0`。
- **必须**断言 API 侧：伪造别人的 sessionId / 非成员访问 → `403` 或 `404`（本项目两处都出现过，以 Task 契约为准），
  且**不是** `200 + 空数组`（空数组会被前端渲染成"没有内容"，把权限问题伪装成空态）。
- **必须**断言"未登录"这一格：无 cookie 时列表接口 401，且页面不渲染任何会话行。
- **不应该**用"置灰 / 点了报错"当隔离：那是**看得到**（可见性已泄漏），只是动不了。

```js
check("V2 房主看到 2 条私聊", ownerRows === 2);            // 夹具里的真实条数
check("V2 成员 A 只看到自己的 1 条", aRows === 1);
check("V2 A 的列表不含 B 的标题", !aText.includes("私聊 · B"));
const probe = await api("/api/guest/sessions/sess_of_B", { cookie: aCookie });
check("V2 A 读 B 的私聊 → 404", probe.status === 404);
```

### V3 归属与层级（必须，且必须与 V1 **成对**）

**这条是 R3 真正的洞**：

> **隔离断言与入口断言必须成对。** 每条"从这里拿掉"的断言（房间会话不进普通会话树、别人的私聊不出现、
> 访客会话不混进 Task 分组）都**必须**配一条"那它在哪、谁来点"的断言。
> 只有前者 = 用户找不到，而测试全绿——R3 就是"隔离做对了、替代入口没测"。

- **必须**断言"在"：目标行落在**指定容器**里（不是全页 `getByText`），容器选择器写进断言：
  `[data-shot-mask="session-rows"]`（左栏树）、`[data-testid="room-sessions-drawer"]`（房间抽屉）、
  `[data-testid="guest-conversation"]`（访客会话）。
- **必须**断言"不在"：同一 id 在不该出现的容器里 `count() === 0`（例：房间会话在左栏树里 0 条，
  依据 `src/session-rows.ts:616` `ordinarySessionsOf` 过滤 `roomId !== undefined`）。
- **必须**断言**层级/深度**时量几何而不是只读属性：子行左缘 − 父行左缘 === `SESSION_TREE_INDENT`（+ 竖线），
  深度常量从**实现**读（`frontend/src/design/layout.ts`），不在测试里写第二份数（`frontend/test/session-tree.mjs` 的做法）。
- **必须**把"这条行在哪个分组标题下"断言成**结构**（段标题 + 行的共同祖先），不是"页面上同时有标题和行"。

```js
check("V3 房间会话不在普通会话树", (await page.locator('[data-shot-mask="session-rows"] [data-testid="sess_dm_1"]').count()) === 0);
check("V3 私聊段标题带属主名", /私聊 · xu/.test(drawerText));
const d = (id) => page.evaluate((id) => {
  const row = document.querySelector(`[data-testid="${id}"]`);
  return row === null ? null : { left: row.getBoundingClientRect().left, depth: row.closest("[data-tree-depth]")?.dataset.treeDepth };
}, id);
check("V3 子行深度 = 父 + 1", Number((await d("sess_child")).depth) === Number((await d("sess_root")).depth) + 1);
```

### V4 身份可视化：自己的靠右、别人的靠左（必须）

**规则出处**（不是本文发明）：`knowledge/design/chat.md:113`——用户 2026-11-02 拍板
「像微信，发起方始终在右」，并明确「**群聊时只有自己发的话在右**」；主对话区与抽屉 PeerPanel「同一套渲染」。
2026-12-17 用户对房间重申同一句：「**发送人的消息始终靠右，房间也是这个原则**」。

- **必须**按 **author 与当前查看者比对**决定朝向，**不按位置/顺序猜**（不能"第一条是我"）：
  - 会话消息：`identity = authorOfMessage(...)`（`frontend/src/App.tsx:7099`）→
    `mine = identity.kind === "user" && identity.id === profile.id`；
  - 房间消息：`mine = message.authorType === "user" && message.authorId === viewer.id`
    （房间行上已有 `data-author-type` / `data-author-id`，`room-view.tsx:591`）；
  - **解析不到 author → 靠左**（不猜成"我"；与 `chat.md` 定时任务那条同源纪律：未知 kind 不得回落成「我」）。
- **必须**在**同一屏**里放一条自己的、一条别人的做对照（成对），并断言**两条**都到位——
  只断言"我靠右"会让"全都靠右"也绿（R3 之前房间是**全都靠左**，另一种同样错）。
- **必须**量**几何**，判据用"消息块相对列中线"（不依赖 padding 常量）：

```js
const midOf = async (wrapper) => {
  const r = await wrapper.evaluate((el) => {
    const col = el.closest('[data-shot-mask="room-body"], [data-shot-mask="chat-body"]') ?? el.parentElement;
    const b = col.getBoundingClientRect();
    return { mid: b.left + b.width / 2, box: el.querySelector('[data-testid="message-text"]').getBoundingClientRect().toJSON() };
  });
  return { mid: r.mid, centerX: r.box.x + r.box.width / 2 };
};
const mine = await midOf(page.locator('[data-testid="room-message"][data-author-id="xu"]'));
const other = await midOf(page.locator('[data-testid="room-message"][data-author-id="coder"]'));
check("V4 我发的靠右", mine.centerX > mine.mid + 20, JSON.stringify(mine));
check("V4 别人的靠左", other.centerX < other.mid - 20, JSON.stringify(other));
```

- **必须**同时断言**头部顺序不随朝向反转**：`头像 · 名字 · 时间` 的子元素序列在两侧一致
  （`chat.md:113` 的原始教训：`flex-row-reverse` 会把顺序读成「时间 名字 头像」）。
  选择器：`[data-testid="message-header"]` 的直接子元素 `textContent` 序列。
- **应该**断言**条数**：靠谱的朝向断言是"每一条 user 行都符合判据"，条数 === 夹具条数（防止只测首条）。

### V5 真实链路（必须至少一条）

- **必须**有一条走**真后端 + 真 DOM** 的用例（`scripts/e2e/*.mjs` 那种形态：真登录、真 API、不 route mock）。
  理由：route-mock 只能证明"前端按我给的形状画对了"；后端裁可见性的规则（`src/rooms/session-list.ts` 的
  「房主全部 / 成员只有自己的」）在 mock 里**不存在**。
- **必须**按四层给断言，任一层红都能定位：
  1. 数据在（`GET …/sessions` 含该 id）——排除"不是可见性问题"；
  2. 入口在（DOM 命中数、视口内）；
  3. 点开后有行、行可打开；
  4. 打开的是**这一条**（URL/标题/`data-seq` 指向它，不是"打开了某个会话"）。
- **必须**让失败信息说出**哪一侧**：`[可见性] 正方向：房主在房间视图找不到「会话」入口（room-sessions-entry 命中 0）`，
  而不是 `waitForSelector timeout`。
- **不得**在入口缺失时写"退而求其次"的降级断言（R3 的 e2e 就写了：
  `scripts/e2e/room-r3.mjs:405-412`「访客壳没有 DM 按钮（实现现状）——退而求其次断言『访客 UI 能到达它』」）。
  入口缺失就是**红**；实现现状如此，就在 Task 背景里记成已知缺陷 + `todo/` 登记，断言保持红——
  降级断言会把缺陷永久洗白。

## 2 层选择：什么时候组件级够了，什么时候必须上 e2e

| 改动性质 | 最低要求 | 理由 |
|---|---|---|
| `align` / 朝向 / 分组这类**纯渲染函数**（props 决定结果） | 组件级（`frontend/test/*.test.mjs`）+ 一条门禁内几何断言 | 渲染逻辑可离线证明；几何仍要真浏览器 |
| **入口 / 可见性裁剪 / 分组归属**（谁看得见什么） | 门禁内浏览器用例（`run-isolated.mjs --seed …` 或独立 script **进 `package.json` 与 `verify`**） | 这类缺陷只在真实布局+真实数据里出现 |
| **跨身份**（房主 / 成员 / 非成员 / 未登录）、后端裁剪规则参与 | e2e 至少一条（真后端） | mock 里没有后端裁剪这条规则 |

**必须**：任何新写的可见性用例**必须**被 `package.json` 的某个 `test:*` script 引用，并进 `pnpm verify`。
**这条不是形式主义**——本项目实测：`frontend/test/room-dm-ui.mjs` 断言了抽屉内容与点开（T5a–T5d），
但 `grep -rn "room-dm-ui" package.json` **0 命中**，`pnpm verify` 里没有任何一条会跑它；
三轮 R3 检视跑的是别的门禁，所以"它绿不绿"没人知道。**测试存在 ≠ 测试在跑**。
**应该**：不进 `verify` 的手跑脚本，文件头写清“不在门禁”与手跑命令——但那只能证明“存在”，
**不能**当验收证据（检视时这类文件不算证据）。

**与 e2e 侧的分工**（不重复）：e2e 的**执行**与断言维度写 `specs/code/testing/e2e-runbook.md`
（2026-12-17 起含「可见性与入口可达」，同一事故的端到端案例是 C476）；本文管**前端层**（组件 / 门禁 / 真假数据）。
两处对同一件事说法不同时，按**更严**的那条执行，并当场修另一处。

## 3 对齐现状清单（2026-12-17 实核，待阶段 3 落地）

现状比任务书描述更细：`MessageView` 的 `align` **只作用于 user 分支**
（`frontend/src/views/Message.tsx:306`；`278` 的 `headerRight` 也只对 `role === "user" && align === "end"` 生效），
助手分支（`Message.tsx:376`）不读 `align`，恒靠左。所以"全都靠右"并不成立——真实形态是：

| 位置 | 传的 align | 用户消息落位 | 助手消息落位 | 符合「自己靠右、别人靠左」？ |
|---|---|---|---|---|
| 主会话 `frontend/src/App.tsx:7180` | 不传 → 默认 `"end"`（`Message.tsx:165`） | 右 | 左 | **1:1 自述场景正确**；但"别人代发的 user 消息"（agent 发起 / 访客 / 定时任务，`authorOfMessage` 会给出非 user kind）也被画在右 → **错** |
| 房间 `frontend/src/views/room-view.tsx:593-594` | 显式 `"start"` | **左（含我自己）** | 左 | **错**（用户 2026-12-17 重申"房间也是这个原则"） |
| 客侧房间·乐观消息 `frontend/src/views/guest-room.tsx:273-274` | 显式 `"start"` | **左** | — | **错**（这条是访客自己刚发的） |
| 客侧房间·历史消息 `frontend/src/views/guest-room.tsx:373-374` | 显式 `"start"` | 左（含访客自己） | 左 | **错** |
| 客侧 1:1 `frontend/src/views/guest-conversation.tsx:298` | 不传 → `"end"` | 右 | 左 | 正确；`:275`/`:316` 传 `"end"` 的是 assistant（该参数对它们无效） |
| 抽屉 PeerPanel `frontend/src/views/PeerPanel.tsx:179` | 显式 `"start"` | **左** | 左 | **错**（`chat.md:113`：抽屉与主对话区同一套渲染） |
| 历史时间线 `frontend/src/views/SessionHistory.tsx:466` | 不传（role=assistant） | — | 左 | n/a |

**目标判据**（判据本身就可写成断言，见 V4）：

```text
mine = (会话) identity.kind === "user" && identity.id === viewer.id
     = (房间) authorType === "user" && authorId === viewer.id
align = mine ? "end" : "start"     // 解析不到 author → "start"
```

**需要改的位置**：`room-view.tsx:593`、`guest-room.tsx:273`、`guest-room.tsx:373`、`PeerPanel.tsx:179`，
以及主会话 `App.tsx:7180` 的 `align` 表达式（由 `identity` 推，不再依赖默认值）。
**数据齐备**：`author`（`MessageAuthor = {kind,id,name}`，`frontend/src/api/user-message.ts:86`，`App.tsx:7099` 已解析）
与房间的 `authorType/authorId`（`room-view.tsx:591`）都已有——**不需要新数据，只是渲染没用上**。

**测试锚缺口**（阶段 3 补，否则 V4 只能靠弱锚）：

1. 会话消息容器（`Message.tsx:307`）没有 `data-author-id`，房间行有 → 主会话/访客会话的"哪条是谁的"只能靠正文标记定位；
2. 访客房间的阅读列没有 `data-shot-mask`（主区 `chat-body`、房间 `room-body` 有）→ V4 的"相对列中线"退化到 `parentElement`；
3. `Message.tsx:165` 的默认值 `"end"` 让"忘记传 align"静默成一处行为——R3 的分歧正是这样积累的。
   **建议**（阶段 3 定）：把 `align` 改成必填，让每个调用点显式表态；默认值只保留给"确实所有人都一样"的场景。

**状态**：本节是**现状纪录 + 目标判据**，实现归阶段 3 的 coder Task；本文只规定"改完必须能被上面这些断言证明"。

## 4 提测前的五个问题（自查，答不上就不算完成）

1. 这次改动，**谁**该看到它？（点名 principal：房主 / 成员 A / 非成员 / 未登录——不许写"用户"）
2. 有没有一条断言**从默认视图出发**找到入口？（不是从 testid 直接跳进去）
3. 有没有一条**反向**断言？（拿走，或换个身份看）
4. 如果这条断言红了，报错能说出**哪一侧**看不见吗？
5. 这条用例**在 `pnpm verify` 里**吗？（不在 = 不算证据）

## 5 出处与依据

- 用户 2026-12-17：「前端页面的测试用例也要有，因为涉及到可见性了，之前就漏了……如果这个是其他地方漏了，……都应该有一个反面案例」；
- 用户 2026-11-02（`knowledge/design/chat.md:113`）：「像微信，发起方始终在右」+「群聊时只有自己发的话在右」；
- 案例 C477（R3 私聊：数据全对、入口找不到）；
- `specs/code/testing/testing.md` 2.15（几何 / 真实选择器 / 可区分断言）、2.17（先证明测量通道）、
  2.33（写操作从真实读路径取值）、2.20（stub 手法）；
- 实现坐标（2026-12-17 实核）：`frontend/src/views/Message.tsx:165,278,306,376`、`App.tsx:7099,7180`、
  `room-view.tsx:412,591,593`、`guest-room.tsx:273,373`、`guest-conversation.tsx:275,298,316`、
  `PeerPanel.tsx:179`、`room-sessions-drawer.tsx:62,87`、`src/session-rows.ts:616`、
  `scripts/e2e/room-r3.mjs:405-412`、`frontend/test/room-dm-ui.mjs`（不在门禁）。
