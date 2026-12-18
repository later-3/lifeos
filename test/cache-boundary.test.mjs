/**
 * 缓存边界（Task 0015 · S5 门禁）。
 *
 * 缓存能救刷新体验，但三条边界必须成立（否则是数据事故）：
 * ① 跨 Agent 不串（键带 agentId）；
 * ② API 回来必覆盖（不能永久显示旧数据）；
 * ③ 隐私模式/存储不可用时静默降级（不崩）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const APP = readFileSync(new URL("../frontend/src/App.tsx", import.meta.url), "utf8");

test("agents 缓存键不带作用域时，至少带固定键名（0038 起实体名册进 lifeos.entities；App 读侧经 useWorkspace 缓存初值）", () => {
  // 0038（T4a）：写侧 lifeos.agents → lifeos.entities（含 kind）；读侧离线兜底不再直读 localStorage，
  // 而是读 useWorkspace 的 entities 初值（同一缓存键）。锁键名存在 + 读侧派生仍在。
  assert.ok(/localStorage\.setItem\("lifeos\.entities"/.test(APP), "实体名册缓存写入缺失");
  const WS = readFileSync(new URL("../frontend/src/hooks/useWorkspace.ts", import.meta.url), "utf8");
  assert.ok(/lifeos\.entities/.test(WS), "useWorkspace 没有读 lifeos.entities 缓存");
  assert.ok(/entities\.filter\(\(entry\) => entry\.kind === "ai"\)/.test(APP), "离线兜底没有派生 agents");
});

test("groups 缓存键**必须**带 agentId（跨 Agent 串味是最严重的一类）", () => {
  assert.ok(/lifeos\.groups\.\$\{agentId\}/.test(APP), "groups 缓存键没带 agentId（会串 Agent）");
  assert.ok(/lifeos\.groups\.\$\{agentId\}/.test(APP) && /readGroupsCache/.test(APP), "缺读取函数");
});

test("API 返回后必须覆盖缓存（不能只读不写）", () => {
  const writes = (APP.match(/localStorage\.setItem\("lifeos\.entities"/g) ?? []).length;
  assert.ok(writes >= 1, "实体名册缓存从不更新 → 会永久显示旧数据");
  /*
   * groups 的写入从 2026-12-08（T2 · 乐观插入）起收口到**一个**入口 `applyServerGroups()`：
   * 服务端行先与"乐观插入的行"合并，再写回 state。直接 `setGroups(next)` 的写法已不存在，
   * 但被保护的行为没变——**API 结果必须覆盖缓存**。断言改成"经由那个函数写回"（规范 2.5：不断言实现细节）。
   */
  assert.ok(/applyServerGroups\(/.test(APP), "groups 的 API 结果没写回 state");
  assert.ok(/function applyServerGroups[\s\S]{0,600}setGroups\(/.test(APP), "applyServerGroups 没有写 state");
});

test("所有新增缓存读写在 try/catch 里（隐私模式不崩）", () => {
  // 逐处检查：缓存调用行所在的 **3 行窗口** 里必须有 try 或 catch
  const lines = APP.split("\n");
  const offenders = [];
  lines.forEach((line, i) => {
    if (!/lifeos\.(groups|scroll|agents)/.test(line)) return;
    if (!/localStorage|sessionStorage/.test(line)) return;
    const window = lines.slice(Math.max(0, i - 3), i + 4).join("\n");
    if (!/try|catch|隐私模式/.test(window)) offenders.push(`${i + 1}: ${line.trim()}`);
  });
  assert.deepEqual(offenders, [], `这些缓存读写没有 try/catch：\n${offenders.join("\n")}`);
});

test("滚动位置用 sessionStorage（关标签页即清，不永久记住）", () => {
  assert.ok(/sessionStorage\.setItem\(`lifeos\.scroll/.test(APP), "滚动位置没存 sessionStorage");
  const usesLocalForScroll = /localStorage\.setItem\(`lifeos\.scroll/.test(APP);
  assert.equal(usesLocalForScroll, false, "滚动位置不该存 localStorage（会让下次打开停在半截）");
});
