// Task 跨 feature 同号消歧（Task 0066）。
// 纯逻辑 + 临时家目录，不起服务、不调模型。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { taskEntryOf } from "../src/session-rows.ts";
import { resolveTaskDir, resolveTaskCandidates } from "../src/tasks.ts";

const row = (id, featureId, title) => ({ id, featureId, title, status: "进行中", type: "development" });

/** 手搓一个索引：同一 id 出现在两个 feature 里（真实数据就是这样）。 */
function indexOf(rows) {
  const byKey = new Map();
  const byId = new Map();
  for (const item of rows) {
    byKey.set(`${item.featureId}\u0000${item.id}`, item);
    byId.set(item.id, [...(byId.get(item.id) ?? []), item]);
  }
  return { byKey, byId };
}

test("R1 【核心】同号两条 → 按会话自己的 featureId 各取各的，不串", async () => {
  const index = indexOf([
    row("0034", "f-default", "默认里的三十四"),
    row("0034", "f-5x5c34tk4m3g", "群聊里的三十四"),
  ]);
  assert.equal(taskEntryOf(index, "0034", "f-default")?.title, "默认里的三十四");
  assert.equal(taskEntryOf(index, "0034", "f-5x5c34tk4m3g")?.title, "群聊里的三十四");
});

test("R2 【活性·不猜】同号且没有 featureId → null（改回“取第一条”必红）", async () => {
  const index = indexOf([
    row("0034", "f-default", "默认里的三十四"),
    row("0034", "f-5x5c34tk4m3g", "群聊里的三十四"),
  ]);
  assert.equal(taskEntryOf(index, "0034", undefined), null,
    "同号多条且无 featureId 时必须返回 null —— 拿第一条就是改前的串号行为");
});

test("R3 唯一同号（只在一个 feature 里有）→ 不带 featureId 也能取到", async () => {
  const index = indexOf([row("0011", "f-5x5c34tk4m3g", "唯一")]);
  assert.equal(taskEntryOf(index, "0011", undefined)?.title, "唯一");
});

test("R4 featureId 指错（该 feature 里没有这个号）→ 回落到“唯一”判断，不硬造", async () => {
  const index = indexOf([row("0011", "f-5x5c34tk4m3g", "唯一")]);
  assert.equal(taskEntryOf(index, "0011", "f-other")?.title, "唯一", "全库唯一时可以回落");
  const two = indexOf([row("0011", "a", "A"), row("0011", "b", "B")]);
  assert.equal(taskEntryOf(two, "0011", "f-other"), null, "全库有多条且 featureId 不命中 → null");
});

/** 造一个只有两个 feature、每个一条同号 Task 的家目录。 */
async function homeWithDuplicate() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-dup-"));
  process.env.LIFEOS_HOME = home;
  const base = join(home, "agents", "coder", "projects", "lifeos", "features");
  for (const [fid, dirName] of [["f-default", "0034-默认那条"], ["f-gossip", "0034-群聊那条"]]) {
    const dir = join(base, fid, "tasks", dirName);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "task.md"), `# ${dirName}\n\nID: 0034\n类型：development\n类别：A\n状态：进行中\n`, "utf8");
  }
  return home;
}

test("R5 resolveTaskDir：带 featureId 精确命中；不带且同号 → undefined（不猜）", async () => {
  const home = await homeWithDuplicate();
  const ctx = { agentId: "coder", projectId: "lifeos" };
  try {
    const a = await resolveTaskDir(ctx, "0034", "f-default");
    const b = await resolveTaskDir(ctx, "0034", "f-gossip");
    assert.ok(a?.includes("0034-默认那条"), `f-default 应命中默认那条，实际 ${a}`);
    assert.ok(b?.includes("0034-群聊那条"), `f-gossip 应命中群聊那条，实际 ${b}`);
    assert.equal(await resolveTaskDir(ctx, "0034"), undefined,
      "同号且没有 featureId 时必须 undefined（改前是取第一条）");
    assert.deepEqual((await resolveTaskCandidates(ctx, "0034")).sort(), ["f-default", "f-gossip"],
      "候选要能报出来，供报错文案告诉调用方带哪个 featureId");
  } finally { const { rm } = await import("node:fs/promises"); await rm(home, { recursive: true, force: true }); }
});
