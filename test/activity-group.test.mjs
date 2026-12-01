/**
 * 过程区二级折叠的纯函数契约（Task 0042 · P2）。
 *
 * 实测依据（真会话 `01a21597`）：整轮 434 块 = 309 工具 + 116 思考 + 8 正文。
 * - 折叠态：2 行 / scrollHeight 1,421 / clientHeight 844 → 可以滚，但看不到具体动作
 * - 点开过程区：scrollHeight **19,701** → 一条 2.3 万像素的长条
 * - 按"工具名 + 相邻合并 + 思考不切组"分组：**46 组**（策略对比：思考也切组 = 266 组，几乎等于不分组）
 *
 * 参考：pi-desktop `apps/desktop/src/lib/activity-group-folding.ts:18-24`
 * （`groupActive || !collapseSettled` —— 只有正在跑的那组默认展开）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { groupActivity, groupLabel, groupStartsOpen } from "../frontend/src/api/activity-group.ts";

const tool = (name, running = false) => ({ type: "toolCall", name, running });
const think = () => ({ type: "thinking" });
const text = () => ({ type: "text" });

/** 用块数组本身当下标（indexes = 0..n-1）。 */
function group(blocks, turnLive = false) {
  return groupActivity(blocks, blocks.map((_, i) => i), { turnLive });
}

test("P2-1 相邻同名合并：bash × 12 是 1 组", () => {
  const blocks = Array.from({ length: 12 }, () => tool("bash"));
  const groups = group(blocks);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].indexes.length, 12);
  assert.equal(groups[0].kind, "bash");
});

test("P2-2 不连续的不合并：bash×3 → read×2 → bash×4 = 3 组", () => {
  const blocks = [
    ...Array.from({ length: 3 }, () => tool("bash")),
    ...Array.from({ length: 2 }, () => tool("read")),
    ...Array.from({ length: 4 }, () => tool("bash")),
  ];
  const groups = group(blocks);
  assert.deepEqual(groups.map((g) => [g.kind, g.indexes.length]), [
    ["bash", 3],
    ["read", 2],
    ["bash", 4],
  ]);
});

test("P2-3 **思考不切组**：thought→bash→thought→bash 仍是 1 个 bash 组", () => {
  const blocks = [think(), tool("bash"), think(), tool("bash")];
  const groups = group(blocks);
  assert.equal(groups.length, 1, "思考不能把同一串 bash 切碎");
  assert.equal(groups[0].kind, "bash");
  assert.equal(groups[0].indexes.length, 4, "思考块留在组内（原顺序）");
  const label = groupLabel(groups[0], blocks);
  assert.equal(label.count, 2, "工具数只数工具");
  assert.equal(label.thinking, 2, "思考数单独标出（否则用户以为它没想过）");
});

test("P2-4 一轮以思考开头：思考并进**第一个**工具组（不产生只有思考的孤组）", () => {
  const blocks = [think(), think(), tool("bash"), tool("bash")];
  const groups = group(blocks);
  assert.deepEqual(groups.map((g) => g.kind), ["bash"], "开头两段思考属于下一个动作的意图，合在一起读");
  assert.equal(groups[0].indexes.length, 4);
  assert.deepEqual(groups[0].indexes, [0, 1, 2, 3]);

  // 整轮只有思考（没有工具）：它自己就是一组，不能丢
  const onlyThinking = group([think(), think()]);
  assert.equal(onlyThinking.length, 1);
  assert.equal(onlyThinking[0].kind, "thinking");
  assert.equal(onlyThinking[0].indexes.length, 2);
});

test("P2-5 真实形态（309 工具 + 116 思考）→ 组数 3–60，绝不是 300+", () => {
  // 复刻实测序列：bash 与 write/edit 交替，中间穿插思考
  const blocks = [];
  for (let i = 0; i < 283; i += 1) {
    blocks.push(tool("bash"));
    if (i % 12 === 0) blocks.push(think());
    if (i % 40 === 0) blocks.push(tool("write"));
    if (i % 55 === 0) blocks.push(tool("edit"));
  }
  const groups = group(blocks);
  assert.ok(groups.length >= 3, `组数应 ≥3，实际 ${groups.length}`);
  assert.ok(groups.length <= 60, `组数应 ≤60，实际 ${groups.length}`);
  const covered = groups.reduce((n, g) => n + g.indexes.length, 0);
  assert.equal(covered, blocks.length, "所有块都必须被分到某一组（一个都不能丢）");
});

test("P2-6 live：只有最后一个组在本轮仍在跑时才是 live，其余不是", () => {
  const blocks = [tool("bash"), tool("write"), tool("bash")];
  const groups = group(blocks, true);
  assert.equal(groups[groups.length - 1].live, true, "最后一组 live");
  assert.equal(groups[0].live, false, "前面的组不 live");
});

test("P2-7 running 的块让所在组 live（哪怕它不是最后一组）", () => {
  const blocks = [tool("bash", true), tool("write"), tool("bash")];
  const groups = group(blocks, false);
  assert.equal(groups[0].live, true, "组内有 running 块 → 该组 live");
  assert.equal(groups[1].live, false);
});

test("P2-8 groupStartsOpen：只有 live 组默认展开；用户在设置里允许时全部展开", () => {
  assert.equal(groupStartsOpen({ groupActive: true }), true);
  assert.equal(groupStartsOpen({ groupActive: false }), false);
  assert.equal(groupStartsOpen({ groupActive: false, collapseSettled: false }), true);
});

test("P2-9 key 稳定：同一块序列每次分组得到的 key 相同（frontend 2.31 不换 key）", () => {
  const blocks = [tool("bash"), tool("write"), tool("bash")];
  const a = group(blocks).map((g) => g.key);
  const b = group(blocks).map((g) => g.key);
  assert.deepEqual(a, b);
  assert.deepEqual(a, ["bash:0", "write:1", "bash:2"]);
});

test("P2-10 只分组，不重排：组内 indexes 单调递增，且并起来等于输入", () => {
  const blocks = [tool("bash"), think(), tool("bash"), tool("read"), think(), tool("read")];
  const groups = group(blocks);
  const flat = groups.flatMap((g) => g.indexes);
  assert.deepEqual(flat, [0, 1, 2, 3, 4, 5], "顺序必须与原始块顺序一致");
  for (const g of groups) {
    for (let i = 1; i < g.indexes.length; i += 1) {
      assert.ok(g.indexes[i] > g.indexes[i - 1], "组内下标必须递增");
    }
  }
});

test("P2-11 空输入 → 空分组（不崩、不产生幽灵组）", () => {
  assert.deepEqual(groupActivity([], []), []);
  assert.deepEqual(groupActivity([text()], []), [], "被过滤掉的块（正文不在这里）不产生组");
});

test("活性验证：把思考也当切组边界，组数会暴涨（说明规则 2 不是白写的）", () => {
  const blocks = [];
  for (let i = 0; i < 40; i += 1) {
    blocks.push(tool("bash"), think());
  }
  const good = group(blocks).length;
  // 复刻"思考也切组"的坏规则
  const bad = [];
  let current;
  for (let i = 0; i < blocks.length; i += 1) {
    const kind = blocks[i].type === "toolCall" ? blocks[i].name : blocks[i].type;
    if (current === undefined || current.kind !== kind) {
      current = { kind, n: 0 };
      bad.push(current);
    }
    current.n += 1;
  }
  assert.equal(good, 1, "我们的规则：40 个 bash（各带一段思考）= 1 组");
  assert.equal(bad.length, 80, "坏规则：80 组（等于没分组）");
  assert.ok(bad.length > good * 10, "差距 >10 倍 —— 这条证明规则 2 是必要的");
});
