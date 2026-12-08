// 启动迁移：把历史派活关系补成父会话里的 `lifeos_child_link {origin:"backfill"}`（Task 0005 · 第 2 项）。
//
// 活性：
// - 去掉标记 → 每次都重扫（T2 会看到重复写/重复耗时）；标记本身由 T2 锁；
// - 不去重（父会话已有这条边）→ T3 重复写一条 → 边变两条 → 前端挂两次；
// - 直接追加 JSONL（不走 appendCustomEntry）→ T1 会读不到（链没写对）或 T4 坏行。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent } from "../src/agents.ts";
import { clearSessionScanCache } from "../src/session-rows.ts";
import { backfillChildLinksOnce, clearChildLinkMarker, childLinkMarkerPath } from "../src/child-link-backfill.ts";
import { CHILD_LINK_ENTRY, childLinksFromBranch } from "../src/child-link.ts";
import { SessionManager } from "@earendil-works/pi-coding-agent";

const userEntry = (at = "2026-12-01T00:01:00.000Z") => ({ type: "message", timestamp: at, message: { role: "user", content: [{ type: "text", text: "hi" }] } });
const assistantEntry = (at = "2026-12-01T00:02:00.000Z") => ({ type: "message", timestamp: at, message: { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop" } });
const agentOrigin = (initiatorSessionId, at = "2026-12-01T00:00:30.000Z") => ({
  type: "custom", timestamp: at, customType: "lifeos_turn_origin",
  data: { kind: "agent", agentId: "beta", via: "lifeos_send", initiatorSessionId, callId: "tc-1" },
});
const userOrigin = (at = "2026-12-01T00:00:30.000Z") => ({
  type: "custom", timestamp: at, customType: "lifeos_turn_origin", data: { kind: "user" },
});

const lines = (id, entries) => [
  JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-12-01T00:00:00.000Z", cwd: "/tmp" }),
  ...entries.map((entry) => JSON.stringify(entry)),
].join("\n") + "\n";

async function writeSession(home, agentId, projectId, id, entries) {
  const dir = join(home, "agents", agentId, "projects", projectId, "sessions");
  await mkdir(dir, { recursive: true });
  const file = join(dir, `2026-12-01T00-00-00-000Z_${id}.jsonl`);
  await writeFile(file, lines(id, entries), "utf8");
  return file;
}

async function fixture() {
  clearSessionScanCache();
  const home = await mkdtemp(join(tmpdir(), "lifeos-backfill-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  await createAgent({ id: "alpha", name: "Alpha" });
  await createAgent({ id: "beta", name: "Beta" });
  await mkdir(join(home, "projects", "lifeos"), { recursive: true });
  await writeFile(join(home, "projects", "lifeos", "project.json"),
    JSON.stringify({ schemaVersion: 1, id: "lifeos", name: "lifeos", path: join(home, "fake-project") }), "utf8");
  return home;
}

/** 读一个会话文件里登记的子边（用 Pi 的读法，证明写进去的能被读回来）。 */
async function linksOf(agentId, projectId, sessionId) {
  const dir = join(process.env.LIFEOS_HOME, "agents", agentId, "projects", projectId, "sessions");
  const file = join(dir, `2026-12-01T00-00-00-000Z_${sessionId}.jsonl`);
  const manager = SessionManager.open(file, dir, "/tmp");
  return childLinksFromBranch(manager.getBranch());
}

test("T1 跨 Agent 历史派活 → 父会话补上一条 backfill 边（走 appendCustomEntry，能被读回）", async () => {
  const home = await fixture();
  await writeSession(home, "alpha", "workspace", "s-parent", [userEntry(), assistantEntry()]);
  await writeSession(home, "beta", "lifeos", "s-child", [agentOrigin("s-parent"), userEntry(), assistantEntry()]);

  const result = await backfillChildLinksOnce({ home });
  assert.equal(result.skipped, false);
  assert.equal(result.linked, 1, `应当补 1 条边（实测 ${JSON.stringify(result)}）`);

  const links = await linksOf("alpha", "workspace", "s-parent");
  assert.equal(links.length, 1, "父会话里必须读得回这条边（走 appendCustomEntry → Pi 写的链是完整的）");
  assert.deepEqual(links[0], {
    sessionId: "s-child", agentId: "beta", projectId: "lifeos", origin: "backfill", at: links[0].at,
  });
});

test("T2 标记：第二次直接跳过（不重扫、不重写）", async () => {
  const home = await fixture();
  await writeSession(home, "alpha", "workspace", "s-parent", [userEntry()]);
  await writeSession(home, "beta", "lifeos", "s-child", [agentOrigin("s-parent"), userEntry()]);

  const first = await backfillChildLinksOnce({ home });
  assert.equal(first.skipped, false);
  const marker = JSON.parse(await readFile(childLinkMarkerPath(home), "utf8"));
  assert.equal(marker.schemaVersion, 1);
  assert.equal(typeof marker.completedAt, "string");

  const second = await backfillChildLinksOnce({ home });
  assert.equal(second.skipped, true, "标记在 → 不重跑（否则每次启动都扫全库）");
  assert.equal(second.linked, first.linked, "返回值反映当初那次");

  // 活性：删掉标记检查 → second.skipped 变 false
});

test("T3 幂等：父会话已经有这条边（工具写的）→ 不再补一条重复的", async () => {
  const home = await fixture();
  const parentFile = await writeSession(home, "alpha", "workspace", "s-parent", [userEntry()]);
  /*
   * 既有边用 **Pi 的写通道**造：真实数据里它就是 `appendCustomEntry` 写的（有 id/parentId 链）。
   * 直接往文件里塞一行裸 JSON 不在链上，`getBranch()` 读不到它 —— 那测的就不是"已有边"了。
   */
  const parentDir = join(home, "agents", "alpha", "projects", "workspace", "sessions");
  const manager = SessionManager.open(parentFile, parentDir, "/tmp");
  manager.appendCustomEntry(CHILD_LINK_ENTRY, {
    sessionId: "s-child", agentId: "beta", projectId: "lifeos", origin: "tool", toolCallId: "tc-1", at: "2026-12-01T00:03:00.000Z",
  });
  await writeSession(home, "beta", "lifeos", "s-child", [agentOrigin("s-parent"), userEntry()]);

  const result = await backfillChildLinksOnce({ home });
  assert.equal(result.linked, 0, "已有边 → 不补");
  const links = await linksOf("alpha", "workspace", "s-parent");
  assert.equal(links.length, 1, "重复的边会让前端把同一会话挂两次");
  assert.equal(links[0].origin, "tool", "原来那条不动（backfill 不覆盖既有事实）");
});

test("T4 第 1 轮是用户自己的会话 → 不补边（它不是被派活开出来的）", async () => {
  const home = await fixture();
  await writeSession(home, "alpha", "workspace", "s-parent", [userEntry()]);
  await writeSession(home, "alpha", "workspace", "s-self-made", [userOrigin(), userEntry()]);

  const result = await backfillChildLinksOnce({ home });
  assert.equal(result.linked, 0, "用户自己开的会话没有父（判据来自 scanSessionFile 的 parentSessionId）");
});

test("T5 父会话不存在（孤儿指针）→ 跳过，不写孤儿边", async () => {
  const home = await fixture();
  await writeSession(home, "beta", "lifeos", "s-child", [agentOrigin("s-missing-parent"), userEntry()]);
  const result = await backfillChildLinksOnce({ home });
  assert.equal(result.linked, 0);
  assert.equal(result.failed, 0, "跳过不是失败（如实分类）");
});

test("T6 坏文件不拖垮整批：一个会话文件坏掉，其余照补", async () => {
  const home = await fixture();
  const dir = join(home, "agents", "alpha", "projects", "workspace", "sessions");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "2026-12-01T00-00-00-000Z_s-broken.jsonl"), "{not json\n", "utf8");
  await writeSession(home, "alpha", "workspace", "s-parent", [userEntry()]);
  await writeSession(home, "beta", "lifeos", "s-child", [agentOrigin("s-parent"), userEntry()]);

  const result = await backfillChildLinksOnce({ home });
  assert.equal(result.linked, 1, "坏文件被跳过，好的一条照补");
  assert.ok((await stat(childLinkMarkerPath(home))).isFile(), "仍然写标记（这一批已经处理完了）");
});

test("T7 force 重跑：忽略标记，但不会重复写边（第二道幂等）", async () => {
  const home = await fixture();
  await writeSession(home, "alpha", "workspace", "s-parent", [userEntry()]);
  await writeSession(home, "beta", "lifeos", "s-child", [agentOrigin("s-parent"), userEntry()]);

  await backfillChildLinksOnce({ home });
  const forced = await backfillChildLinksOnce({ home, force: true });
  assert.equal(forced.skipped, false, "force 强制重跑");
  assert.equal(forced.linked, 0, "重跑也不重复写（父会话已有这条边）");
  assert.equal((await linksOf("alpha", "workspace", "s-parent")).length, 1);

  await clearChildLinkMarker(home);
  const afterClear = await backfillChildLinksOnce({ home });
  assert.equal(afterClear.skipped, false, "清掉标记后重新跑（排障用）");
});
