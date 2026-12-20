// Task 0001 · 阶段 1 迁移（P0-A）：账号 id 统一——users/<legacy>/ → users/<ownerId>/。
//
// 锁四件事（可重入 / 可回滚 / 数据保全 / LEGACY 指针）：
// ① 迁移后 user.json 的 id = identity users.id、**name 保留**（ensureOwnerEntity 继承的数据源）；
// ② 幂等：重复跑是 no-op（计数不变）；
// ③ 回滚：按 LEGACY 指针反向 rename、指针删除；
// ④ 没有旧目录（全新家目录）→ status "nothing"（不造目录）。
// 活性：把"目标目录已存在 → 跳过"的闸删掉 → ② 必红（迁移会重复 rename 报错）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, mkdir, readFile, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { runIdentityMigration, rollbackIdentityMigration } from "../src/migrations/users-id.ts";
import { ensureOwnerUser } from "../src/identity.ts";

/** 夹具：全新家目录 + 旧用户实体 users/xu/user.json（id="xu"，name="小明"）。 */
async function legacyHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-mig-"));
  process.env.LIFEOS_HOME = home;
  await installHome(process.cwd(), home);
  const owner = ensureOwnerUser(); // identity owner（u-…）
  const dir = join(home, "users", "xu");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "user.json"), JSON.stringify({ id: "xu", name: "小明", createdAt: "2026-12-01T00:00:00Z" }, null, 2));
  return { home, owner, legacyDir: dir };
}

test("迁移：users/xu → users/<ownerId>，user.json 的 id 改写、name 保留、LEGACY 指针在", async () => {
  const { home, owner, legacyDir } = await legacyHome();
  try {
    const result = await runIdentityMigration(home);
    assert.equal(result.status, "migrated");
    assert.equal(result.from, "xu");
    assert.equal(result.to, owner.id);

    const json = JSON.parse(await readFile(join(home, "users", owner.id, "user.json"), "utf8"));
    assert.equal(json.id, owner.id, "user.json 的 id 改写为 identity id（四套 id 的一套就地消灭）");
    assert.equal(json.name, "小明", "name 保留（ensureOwnerEntity 首建继承的数据源）");

    const pointer = await readFile(join(home, "users", "LEGACY-xu"), "utf8");
    assert.equal(pointer.trim(), owner.id, "LEGACY 指针指向新 id（回滚依据）");
    assert.equal(await readdir(join(home, "users")).then((names) => names.includes("xu")), false, "旧目录已 rename");
    void legacyDir;
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("幂等：重复跑是 no-op（迁移后 status=skipped，文件不动）", async () => {
  const { home, owner } = await legacyHome();
  try {
    await runIdentityMigration(home);
    const before = await readFile(join(home, "users", owner.id, "user.json"), "utf8");
    const again = await runIdentityMigration(home);
    assert.equal(again.status, "skipped");
    assert.equal(await readFile(join(home, "users", owner.id, "user.json"), "utf8"), before, "重入不改文件");
    assert.equal(await readdir(join(home, "users")).then((names) => names.filter((n) => n.startsWith("LEGACY-")).length), 1, "指针仍恰一版");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("回滚：按 LEGACY 指针反向 rename、指针删除", async () => {
  const { home } = await legacyHome();
  try {
    await runIdentityMigration(home);
    const { reverted } = await rollbackIdentityMigration(home);
    assert.equal(reverted, "xu");
    assert.equal(await readdir(join(home, "users")).then((names) => names.includes("xu")), true, "旧目录恢复");
    const json = JSON.parse(await readFile(join(home, "users", "xu", "user.json"), "utf8"));
    assert.equal(json.id, "xu", "回滚后 id 回到旧值（数据保全）");
    assert.equal(await readdir(join(home, "users")).then((names) => names.filter((n) => n.startsWith("LEGACY-")).length), 0, "指针已删");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("全新家目录（没有旧用户目录）→ status nothing，不造 users/ 子目录", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-mig-empty-"));
  process.env.LIFEOS_HOME = home;
  await installHome(process.cwd(), home);
  try {
    const result = await runIdentityMigration(home);
    assert.equal(result.status, "nothing");
    const names = await readdir(join(home, "users")).catch(() => []);
    assert.equal(names.filter((n) => !n.startsWith("."))?.some((n) => n.startsWith("u-")), false, "不造空实体目录");
  } finally { await rm(home, { recursive: true, force: true }); }
});
