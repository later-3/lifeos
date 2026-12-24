// Task 0001 · 载体唯一写侧（P0-D）：显示名的唯一写入口 = human 实体；user.json 停写 name。
//
// 锁四件事：
// ① GET /api/profile：id = identity `users.id`（唯一账号 id）、name = 实体名——「· 我」判据可达；
// ② 改名（PUT）后**四个消费点同时变**：/api/profile、/api/entities、rooms 成员名、message-author；
// ③ user.json **停写 name**：PUT 后 users/<id>/user.json 的 name 保持旧值（只读遗物）；
// ④ 全新家目录（无迁移前名）→ ensureOwnerEntity 继承 identity username "owner"（一次性继承链兜底）。
//
// 活性：把 PUT 的 writeAgent 改回 writeProfile（旧载体）→ ②③ 必红；
// 把 message-author deps 改回 readProfile → ② 的 author 断言红。
import { test } from "node:test";
import assert from "node:assert/strict";
import { rm, readdir, readFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { start } from "./server-harness.mjs";
import { ensureOwnerUser } from "../src/identity.ts";
import { ensureOwnerEntity } from "../src/agents.ts";
import { defaultProfileName } from "../src/profile.ts";
import "../src/agents.ts";
import { userDisplayNameOf } from "../src/rooms/store.ts";
import { authorOf } from "../src/message-author.ts";
import { runIdentityMigration } from "../src/migrations/users-id.ts";

const NEW_NAME = "易名之后";

/** 全链路夹具：服务 + 迁移（users/<legacy>→ownerId）+ identity owner id。 */
async function booted() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-carrier-"));
  process.env.LIFEOS_HOME = home;
  const { mkdir, writeFile } = await import("node:fs/promises");
  const legacyDir = join(home, "users", "xu");
  await mkdir(legacyDir, { recursive: true });
  await writeFile(join(legacyDir, "user.json"),
    JSON.stringify({ id: "xu", name: "改名之前", createdAt: "2026-12-01T00:00:00Z" }), "utf8");
  const { server, base } = await startOn(home);
  const owner = ensureOwnerUser();
  // 真机场景（T3 · A2）：实体在迁移前已存在，name 是旧硬编码 "owner"、无 createdAt；
  // 迁移从旧档案一次性继承显示名并回填 createdAt。
  await mkdir(join(home, "agents", owner.id), { recursive: true });
  await writeFile(join(home, "agents", owner.id, "agent.json"),
    JSON.stringify({ schemaVersion: 1, id: owner.id, name: "owner", kind: "human" }), "utf8");
  await runIdentityMigration(home, { ownerId: owner.id });
  return { server, base, home, ownerId: owner.id, close: async () => { await server.close(); await rmTree(home); } };
}
import { startOn } from "./server-harness.mjs";
import { flushLogs } from "../src/logging.ts";
import { rmTree } from "./helpers/rm-tree.mjs";

const json = async (base, path, init = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  return { status: response.status, body: await response.json().catch(() => undefined) };
};

test("① GET /api/profile：id = identity users.id、name = 实体名（「· 我」判据可达）", async () => {
  const { base, home, ownerId, close } = await booted();
  try {
    // 继承链（T3 · A2：迁移把旧档案显示名写进已存在的 human 实体，name 不再是占位 "owner"）
    const before = await json(base, "/api/profile");
    assert.equal(before.status, 200);
    assert.equal(before.body.id, ownerId, "id = identity users.id（profile.id === ownerUserId 可达）");
    assert.equal(before.body.name, "改名之前", "首建继承 user.json.name（不是硬编码 owner）");

    // 与 /api/entities 的 human 行一致（载体唯一的可观测判据）
    const entities = await json(base, "/api/entities");
    const human = (entities.body.items ?? []).find((item) => item.id === ownerId);
    assert.equal(human?.name, before.body.name, "profile.name === entities human.name（载体唯一）");
    void home;
  } finally { await close(); }
});

test("② 改名后四个消费点同时变（profile / entities / rooms / message-author）", async () => {
  const { base, home, ownerId, close } = await booted();
  try {
    const put = await json(base, "/api/profile", { method: "PUT", body: JSON.stringify({ name: NEW_NAME }) });
    assert.equal(put.status, 200);
    assert.equal(put.body.id, ownerId, "改名不改 id（实体 id = identity id）");
    assert.equal(put.body.name, NEW_NAME);

    // ① /api/profile
    const profile = await json(base, "/api/profile");
    assert.equal(profile.body.name, NEW_NAME);
    // ② /api/entities
    const entities = await json(base, "/api/entities");
    const human = (entities.body.items ?? []).find((item) => item.id === ownerId);
    assert.equal(human?.name, NEW_NAME, "名册同步");
    // ③ rooms 成员名（单查 + 与 GET 同源）
    assert.equal(await userDisplayNameOf(ownerId), NEW_NAME, "rooms 显示名同步");
    // ④ message-author（production 同形 deps：实体为源）
    const entityOf = async () => {
      const { readAgent } = await import("../src/agents.ts");
      const record = await readAgent(ownerId);
      return { id: record.id, name: record.name };
    };
    const author = await authorOf({ kind: "user" }, { profile: entityOf, guestName: async () => undefined });
    assert.deepEqual(author, { kind: "user", id: ownerId, name: NEW_NAME }, "消息作者同步（id 也是 identity id）");
    void home;
  } finally { await close(); }
});

test("③ user.json 停写 name：PUT 后 users/<ownerId>/user.json 的 name 保持旧值", async () => {
  const { base, home, ownerId, close } = await booted();
  try {
    await json(base, "/api/profile", { method: "PUT", body: JSON.stringify({ name: NEW_NAME }) });
    const userJsonOnDisk = JSON.parse(await readFile(join(home, "users", ownerId, "user.json"), "utf8"));
    assert.notEqual(userJsonOnDisk.name, NEW_NAME, "user.json 停写 name（只读遗物，不再被 PUT 更新）");
    assert.equal(userJsonOnDisk.id, ownerId, "id 字段已是 identity id（迁移改写）");
    void base;
  } finally { await close(); }
});

const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("③b T4：设一次头像四处同图（profile / entities / profile/avatar / agents/:id/avatar）；旧 users/<id>/avatar-* 不再写", async () => {
  const { base, home, ownerId, close } = await booted();
  try {
    const post = await json(base, "/api/profile/avatar", { method: "POST", body: JSON.stringify({ data: PNG_1PX }) });
    assert.equal(post.status, 200, JSON.stringify(post.body));
    assert.equal(post.body.avatar?.kind, "image");

    const profile = await json(base, "/api/profile");
    assert.deepEqual(profile.body.avatar, post.body.avatar, "① /api/profile.avatar");
    const entities = await json(base, "/api/entities");
    const human = (entities.body.items ?? []).find((item) => item.id === ownerId);
    assert.deepEqual(human?.avatar, post.body.avatar, "② /api/entities human.avatar");
    const viaProfile = await fetch(`${base}/api/profile/avatar`);
    assert.equal(viaProfile.status, 200);
    assert.equal(Buffer.from(await viaProfile.arrayBuffer()).toString("base64"), PNG_1PX, "③ /api/profile/avatar 字节同");
    const viaEntity = await fetch(`${base}/api/agents/${ownerId}/avatar`);
    assert.equal(viaEntity.status, 200);
    assert.equal(Buffer.from(await viaEntity.arrayBuffer()).toString("base64"), PNG_1PX, "④ /api/agents/:id/avatar 字节同");

    const legacyNames = await readdir(join(home, "users", ownerId)).catch(() => []);
    assert.deepEqual(legacyNames.filter((n) => /^avatar-/.test(n)), [], "旧 users/<id>/avatar-* 不再产生");

    const del = await json(base, "/api/profile/avatar", { method: "DELETE" });
    assert.equal(del.status, 200);
    assert.equal(del.body.avatar, null);
    assert.equal((await fetch(`${base}/api/profile/avatar`)).status, 404, "清掉后 404");
  } finally { await close(); }
});

test("④ 全新家目录（无迁移前名）→ 默认名取系统名 defaultProfileName()（不是占位 'owner'）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-carrier-empty-"));
  process.env.LIFEOS_HOME = home;
  try {
    const { installHome } = await import("../src/home.ts");
    await installHome(process.cwd(), home);
    const owner = ensureOwnerUser(); // 账号 username 仍可为 "owner"
    const entity = await ensureOwnerEntity();
    assert.equal(entity.name, await defaultProfileName(), "新装显示名取系统名（defaultProfileName）");
    assert.notEqual(entity.name, owner.username, "不再是占位 'owner'");
  } finally { await rmTree(home); }
});
