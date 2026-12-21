// Task 0001 · 阶段 2 迁移（P0-B/C）：E1 拥有关系——仅 ai 恰一行、human 零行、同生共死、归档不删。
//
// 锁五件事：
// ① createAgent 后立刻可查（countByEntity = 1）——写入口与文件**同生共死**（insert 失败 → 文件回滚）；
// ② human 实体 **0 行**（ensureOwnerEntity 不打 E1——"我是谁"由账号 id 决定）；
// ③ archiveAgent **不删** E1（归档可恢复，恢复时归属仍在）；
// ④ 迁移回填：含归档的全部 ai 都有行、幂等（重复跑不再新增）；
// ⑤ 回执路由的同款"不新建"口径在这里的反面：**放行/回滚都不留半成品**。
//
// 活性：把 createAgent 里的 insertEntityOrigin 调用删掉 → ① 必红；
// 把 human 也打上（if 改为全打）→ ② 必红。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, writeFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { createAgent, archiveAgent, ensureOwnerEntity, agentKindOf } from "../src/agents.ts";
import { countByEntity, insertEntityOrigin } from "../src/entity-origin.ts";
import { runIdentityMigration } from "../src/migrations/users-id.ts";
import { ensureOwnerUser } from "../src/identity.ts";

async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-e1-"));
  process.env.LIFEOS_HOME = home;
  await installHome(process.cwd(), home);
  return home;
}

test("① createAgent → E1 恰一行（写入口与文件同生共死）", async () => {
  const home = await freshHome();
  try {
    const created = await createAgent({ name: "Target" });
    assert.ok("id" in created, `创建应成功：${JSON.stringify(created)}`);
    assert.equal(countByEntity(created.id), 1, "恰一行（insert OR IGNORE 幂等）");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("①-活性 insert 失败 → createAgent 报错且**实体目录被回滚**（同生共死）", async () => {
  const home = await freshHome();
  try {
    // 注入失败：SQLite TRIGGER 让 entity_origin 的 INSERT 必然 ABORT（不 mock 模块——真数据库路径）
    const { openGuestDb } = await import("../src/guest/db.ts");
    countByEntity("warmup"); // 先让 ensureTable 建表（触发器引用的表必须已存在）
    openGuestDb().exec("CREATE TRIGGER block_entity_origin BEFORE INSERT ON entity_origin"
      + " BEGIN SELECT RAISE(ABORT, '0002-test-blocked'); END;");
    const result = await createAgent({ name: "Blocked" });
    assert.ok("code" in result && result.code === "create_failed", `insert 失败要冒泡成 create_failed：${JSON.stringify(result)}`);
    // 真实目录断言（Task 0003）：新 id 由 name 派生（全新家目录无重名 → slug 即 id），不猜 "unknown"
    const { entityId } = await import("../src/segments.ts");
    const slug = entityId("Blocked", "url").id;
    const dir = join(home, "agents", slug);
    const exists = await stat(dir).then(() => true).catch(() => false);
    assert.equal(exists, false, "insert 失败 → 实体目录必须被回滚（同生共死）");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("①-M1（0003）insert 之后失败 → **无鬼行**（真 SQLite + 真目录断言）", async () => {
  const home = await freshHome();
  try {
    // 注入"insert 之后失败"：删掉骨架模板 layer-agent.md → ensureAgentLayer 抛
    // （真实缺模板路径，即 reviewer 实测的 ensureDefaultTask 缺 daily 同族）——
    // 此时 insertEntityOrigin **已经成功**（旧行为会留下鬼行）。
    await rm(join(home, "interaction-harness", "skeleton", "layer-agent.md"), { force: true });
    const result = await createAgent({ name: "Target" });
    assert.ok("code" in result && result.code === "create_failed",
      `insert 之后失败要冒泡成 create_failed：${JSON.stringify(result)}`);
    // 真实目录断言：id 由 name 派生（全新家目录无重名）
    const { entityId } = await import("../src/segments.ts");
    const slug = entityId("Target", "url").id;
    const exists = await stat(join(home, "agents", slug)).then(() => true).catch(() => false);
    assert.equal(exists, false, "目录必须被回滚");
    // 真 SQLite 断言：**无鬼行**——insert 成功过一行，catch 补删必须删掉它
    assert.equal(countByEntity(slug), 0, "E1 鬼行必须被 catch 补删（M1）");
    const { openGuestDb } = await import("../src/guest/db.ts");
    const total = Number(openGuestDb().prepare("SELECT COUNT(*) AS n FROM entity_origin").get()?.n ?? 0);
    assert.equal(total, 0, "整表零行（无任何形式的鬼行）");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("② human 实体 0 行（ensureOwnerEntity 不打 E1——评审关门决策）", async () => {
  const home = await freshHome();
  try {
    const entity = await ensureOwnerEntity();
    assert.equal(countByEntity(entity.id), 0, "human 不打 E1（'我是谁'由账号 id 决定）");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("③ archiveAgent 不删 E1（归档可恢复，恢复时归属仍在）", async () => {
  const home = await freshHome();
  try {
    const created = await createAgent({ name: "Archived" });
    assert.ok("id" in created);
    await archiveAgent(created.id);
    assert.equal(countByEntity(created.id), 1, "归档后归属行仍在");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("④ 迁移回填：含归档的全部 ai 都有行、human 不打、幂等（重复跑不新增）", async () => {
  const home = await freshHome();
  try {
    // 夹具：两个 ai（一个归档）+ 一个 human；不经 createAgent（模拟"迁移前就存在的实体"）
    const agentsRoot = join(home, "agents");
    const owner = ensureOwnerUser();
    const make = async (id, name, extra = {}) => {
      const dir = join(agentsRoot, id);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "agent.json"), JSON.stringify({
        schemaVersion: 1, id, name, kind: "ai", defaultProjectId: "workspace", ...extra,
      }), "utf8");
    };
    await make("live-ai", "活跃", {});
    await make("archived-ai", "已归档", { archivedAt: "2026-12-01T00:00:00Z" });
    await ensureOwnerEntity(); // human 实体（agents/<ownerId>/agent.json，kind:"human"）
    assert.equal(agentKindOf({ kind: "human" }), "human");

    const first = await runIdentityMigration(home, { ownerId: owner.id });
    // 3 = 出厂 lifeosagent（installHome 种子）+ live-ai + archived-ai——全部 ai 各一行
    assert.equal(first.e1Backfilled, 3, `含归档的全部 ai 各回填一行：${JSON.stringify(first)}`);
    assert.equal(countByEntity("live-ai"), 1);
    assert.equal(countByEntity("archived-ai"), 1, "归档 ai 也要回填（归档不删 E1）");
    assert.equal(countByEntity(owner.id), 0, "human 零行");

    const second = await runIdentityMigration(home, { ownerId: owner.id });
    assert.equal(second.e1Backfilled, 0, "幂等：重复跑零新增（OR IGNORE）");
  } finally { await rm(home, { recursive: true, force: true }); }
});
