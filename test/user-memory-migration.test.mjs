// M3 · 记忆退场（A5）：`memory/user/default` → `agents/<ownerId>/memory` 的启动时迁移。
//
// 锁五件事：① 迁移后源目录消失、数据（sqlite + AGENTS + config）在目标；
// ② 幂等：第二次是 nothing；③ 目标已有同名生成物（config.yaml / AGENTS.md）**不覆盖**；
// ④ count 前/后一致（traces / policies）；⑤ 冲突（目标已有非生成物同名文件）→ 整次不搬、源与目标都不动。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { migrateUserMemory, memoryCountsOf } from "../src/migrations/user-memory.ts";

const OWNER = "u-11111111-2222-3333-4444-555555555555";

const exists = (path) => stat(path).then(() => true, () => false);

async function makeHome({ target = true } = {}) {
  const home = await mkdtemp(join(tmpdir(), "lifeos-m3-"));
  await mkdir(join(home, "agents", OWNER), { recursive: true });
  await writeFile(join(home, "agents", OWNER, "agent.json"),
    JSON.stringify({ schemaVersion: 1, id: OWNER, name: "xu", kind: "human" }), "utf8");

  const src = join(home, "memory", "user", "default");
  for (const dir of ["data", "logs", "daemon", "skills"]) await mkdir(join(src, dir), { recursive: true });
  await writeFile(join(src, "config.yaml"), "old-config\n", "utf8");
  await writeFile(join(src, "AGENTS.md"), "old-root\n", "utf8");
  for (const dir of ["data", "logs", "daemon", "skills"]) {
    await writeFile(join(src, dir, "AGENTS.md"), `old-${dir}\n`, "utf8");
  }
  const db = new DatabaseSync(join(src, "data", "memos.db"));
  db.exec("CREATE TABLE traces(id TEXT PRIMARY KEY, user_text TEXT); CREATE TABLE policies(id TEXT PRIMARY KEY);");
  db.exec("INSERT INTO traces VALUES ('t1','记忆一'),('t2','记忆二'); INSERT INTO policies VALUES ('p1');");
  db.close();
  await writeFile(join(src, "data", "extra.txt"), "extra\n", "utf8");

  const dst = join(home, "agents", OWNER, "memory");
  if (target) {
    for (const dir of ["logs", "daemon", "skills", "data"]) await mkdir(join(dst, dir), { recursive: true });
    await writeFile(join(dst, "AGENTS.md"), "new-root\n", "utf8");
    await writeFile(join(dst, "config.yaml"), "new-config\n", "utf8");
    await writeFile(join(dst, "data", "AGENTS.md"), "new-data\n", "utf8");
  }
  return { home, src, dst };
}

test("M3-1 迁移：源消失、sqlite 搬进目标、count 前后一致、不覆盖目标已有生成物", async () => {
  const { home, src, dst } = await makeHome();
  try {
    const result = await migrateUserMemory(home);
    assert.equal(result.status, "migrated", JSON.stringify(result));
    assert.equal(result.ownerId, OWNER);
    assert.equal(await exists(src), false, "源 memory/user/default 已消失");
    assert.equal(await exists(join(home, "memory")), false, "空的 memory/ 也被清掉");

    assert.equal(await exists(join(dst, "data", "memos.db")), true, "sqlite 已搬到目标");
    assert.equal(await exists(join(dst, "data", "extra.txt")), true);
    assert.ok(result.movedFiles.includes("data/memos.db"));
    assert.ok(result.movedFiles.includes("data/extra.txt"));
    assert.ok(result.movedFiles.includes("logs/AGENTS.md"));

    // 目标已有同名生成物：不覆盖（保留新内容）
    assert.equal(await readFile(join(dst, "config.yaml"), "utf8"), "new-config\n");
    assert.equal(await readFile(join(dst, "AGENTS.md"), "utf8"), "new-root\n");
    assert.equal(await readFile(join(dst, "data", "AGENTS.md"), "utf8"), "new-data\n");
    assert.deepEqual(result.skipped.map((s) => s.path).sort(), ["AGENTS.md", "config.yaml", "data/AGENTS.md"]);

    // count 前/后一致（traces=2, policies=1）
    assert.deepEqual(result.counts?.before, { traces: 2, policies: 1 });
    assert.deepEqual(result.counts?.after, { traces: 2, policies: 1 });
    assert.deepEqual(memoryCountsOf(join(dst, "data", "memos.db")), { traces: 2, policies: 1 });

    // 层 1 抽样：源里的记忆文本在目标 db 里能读到（不只断言旧的没了）。
    const moved = new DatabaseSync(join(dst, "data", "memos.db"), { readOnly: true });
    try {
      const texts = moved.prepare("SELECT user_text FROM traces ORDER BY id").all().map((r) => r.user_text);
      assert.deepEqual(texts, ["记忆一", "记忆二"]);
    } finally { moved.close(); }
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("M3-2 幂等：第二次迁移是 nothing（源已不存在 → no-op）", async () => {
  const { home, dst } = await makeHome();
  try {
    assert.equal((await migrateUserMemory(home)).status, "migrated");
    const again = await migrateUserMemory(home);
    assert.equal(again.status, "nothing");
    assert.equal(await exists(join(dst, "data", "memos.db")), true, "第二次不动目标");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("M3-3 冲突：目标已有非生成物同名文件（如 data/memos.db）→ 整次不搬、源与目标都不动", async () => {
  const { home, src, dst } = await makeHome();
  try {
    await writeFile(join(dst, "data", "memos.db"), "target-db\n", "utf8");
    const result = await migrateUserMemory(home);
    assert.equal(result.status, "conflict", JSON.stringify(result));
    assert.deepEqual(result.conflicts, ["data/memos.db"]);
    assert.equal(await exists(join(src, "data", "memos.db")), true, "源保持原样（不丢数据）");
    assert.equal(await exists(join(src, "config.yaml")), true);
    assert.equal(await readFile(join(dst, "data", "memos.db"), "utf8"), "target-db\n", "目标不被覆盖");
    assert.equal(await exists(join(dst, "data", "extra.txt")), false, "冲突时不做任何搬运");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("M3-4 owner 不唯一：failed，源保持原样", async () => {
  const { home, src } = await makeHome();
  try {
    const second = "u-99999999-0000-0000-0000-000000000000";
    await mkdir(join(home, "agents", second), { recursive: true });
    await writeFile(join(home, "agents", second, "agent.json"),
      JSON.stringify({ schemaVersion: 1, id: second, name: "另一个", kind: "human" }), "utf8");
    const result = await migrateUserMemory(home);
    assert.equal(result.status, "failed");
    assert.match(result.reason ?? "", /多个 human/);
    assert.equal(await exists(src), true, "不唯一时不猜、不动数据");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("M3-5 memoryCountsOf：库不存在 → null；表不存在该字段 null（不抛）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-m3-counts-"));
  try {
    assert.equal(memoryCountsOf(join(home, "nope.db")), null);
    const db = new DatabaseSync(join(home, "empty.db"));
    db.exec("CREATE TABLE traces(id TEXT);");
    db.close();
    assert.deepEqual(memoryCountsOf(join(home, "empty.db")), { traces: 0, policies: null });
  } finally { await rm(home, { recursive: true, force: true }); }
});
