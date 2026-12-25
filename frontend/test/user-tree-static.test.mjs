/**
 * 左栏用户树的**静态断言**（0001 · A1/A5 的 node 侧部分）——不碰浏览器，沙箱内可跑。
 *
 * 为什么存在：chromium 在 0068 seatbelt 下 SIGSEGV，浏览器 oracle（user-tree.mjs，五断言+双活性）
 * 要等豁免；这一条把**不依赖浏览器的部分**先钉死：
 *
 * 1. **A1 无硬编码**：左栏范围内（限定 App.tsx + guest-owner-group.tsx 两个文件——**不扫全仓**，
 *    `run-facts.ts:254` 的消息署名兜底「我」是 D12b 域的合法存在）不出现硬编码的「我」显示名；
 * 2. **A1 实体名**：owner 行读 `{entry.name}`（P0-D）；「· 我」小标已删（0008：A 线后用户就是普通实体，
 *    名字 = xu），isSelf 仍由后端下发（API 契约不变），UI 不再使用；
 * 3. **A5 容器顺序**：`user-rows` 在 `agent-rows` **之前**（视觉第一的静态保证）且两个 testid 都存在
 *    ——选「顺序断言」而不是只断「testid 仍在」：**重排容器正是 A1 活性想抓的形状**，
 *    只断存在会漏掉「有人把用户段挪回底部」这种回归；结构大改（组件化拆文件）时本条随测试维护。
 *
 * 运行：node --test frontend/test/user-tree-static.test.mjs（cwd = 仓库根）
 */
import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

const APP = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
const GROUP = readFileSync(new URL("../src/views/guest-owner-group.tsx", import.meta.url), "utf8");

test("左栏无硬编码「我」显示名（限定 App.tsx + guest-owner-group.tsx）", () => {
  // name: "我"（UserAvatar 的 profile 硬编码，F2 原状）
  assert.equal(/name:\s*"我"/.test(APP), false, "App.tsx 不得出现 name: \"我\"");
  // 行文本「我」（<span …>我</span> 的旧形状，F2 原状）
  assert.equal(/truncate">\s*我\s*</.test(APP), false, "App.tsx 不得出现行文本硬编码「我」");
  assert.equal(/truncate">\s*我\s*</.test(GROUP), false, "guest-owner-group.tsx 同一口径");
});

test("owner 行读实体名（P0-D；「· 我」小标已删，UI 不再用 isSelf）", () => {
  assert.match(APP, /\{entry\.name\}/, "owner 行显示名必须读实体 name");
  assert.doesNotMatch(APP, /· 我/, "「· 我」小标不得再出现（0008 删除）");
  assert.doesNotMatch(APP, /entry\.isSelf === true/, "UI 不得再消费 isSelf（后端契约保留）");
});

test("A5 容器顺序：user-rows 在 agent-rows 之前（视觉第一的静态保证）且两个 testid 都存在", () => {
  const usersAt = APP.indexOf('data-testid="user-rows"');
  // 锚点用**真实容器行**（ref={agentListRef}）：mask 字符串在前方注释里也出现（:6065），
  // indexOf 会撞上注释而非容器本身——静态断言的锚点必须选只在真实结构里出现的串。
  const agentsAt = APP.indexOf('<div ref={agentListRef}');
  assert.ok(usersAt !== -1, "user-rows testid 必须存在");
  assert.ok(agentsAt !== -1, "agent-rows 容器必须存在");
  assert.ok(usersAt < agentsAt, `用户段（@${usersAt}）必须出现在 agent-rows（@${agentsAt}）之前——重排即 A1 活性想抓的回归`);
});

test("角标接线：AgentAvatar 的 human/AI 角标都已挂载（AvatarBadge 由 agent-avatar.tsx 定义）", () => {
  assert.match(APP, /<AvatarBadge kind="human" size=\{22\} \/>/, "owner 行 human 角标");
  assert.match(APP, /<AvatarBadge kind="ai" size=\{22\} \/>/, "助手行 AI 角标");
  const avatarTsx = readFileSync(new URL("../src/views/agent-avatar.tsx", import.meta.url), "utf8");
  assert.match(avatarTsx, /data-testid=\{`avatar-badge-\$\{kind\}`\}/, "badge testid 几何断言的锚点");
});
