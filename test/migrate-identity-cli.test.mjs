// Task 0001 · P1：迁移 CLI 的**真入口**冒烟 + 两段式护栏。
//
// 锁七件事：
// ① `--help` 不再 SyntaxError（根因：`scripts/migrate-identity.mjs:8` 的 `import { process } from "node:process"`）；
// ② `--scope=files` 只改 git 跟踪的文件：改名 + user.json.id + LEGACY 指针 + 实体名继承，**不创建 state/**；
// ③ owner id 可由 agents/<id>/agent.json（kind=human）解析；没有实体时拒绝（files 段不查运行库）；
// ④ 迁移后出现第二个 u-* 目录 → 中止（旧版本在空 state/ 下捏造新 owner 的签名）；
// ⑤ `--rollback` 还原旧目录与 user.json.id；
// ⑥ 护栏：files 段内 ensureOwnerUser / openGuestDb / storeFor 调用即 throw（单测直接调用）；
// ⑦ runtime 段在无 state/ 时明确失败且不创建 state/。
//
// 活性（真的跑过，记录在 log.md）：删掉修复 → ① 红；files 段内插一次 ensureOwnerUser() → ② 红；
// 删掉 second-owner 断言 → ④ 红。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runIdentityMigration, findHumanOwnerIds, identityMigrationPending, previewIdentityMigration } from "../src/migrations/users-id.ts";
import { activeMigrationScope, withMigrationScope } from "../src/migrations/scope.ts";
import { ensureOwnerUser } from "../src/identity.ts";
import { closeGuestDb, openGuestDb } from "../src/guest/db.ts";
import { flushLogs } from "../src/logging.ts";
import { storeFor } from "../src/memory/store.ts";

const SCRIPT = join(process.cwd(), "scripts", "migrate-identity.mjs");
const OWNER = "u-11111111-2222-3333-4444-555555555555";
const OTHER = "u-99999999-0000-0000-0000-000000000000";

/** 夹具：临时家目录。默认 = human 实体 agents/<OWNER> + 旧用户目录 users/xu。 */
async function makeHome({ entity = true, legacy = "xu", ai = false } = {}) {
  const home = await mkdtemp(join(tmpdir(), "lifeos-cli-"));
  if (entity) {
    await mkdir(join(home, "agents", OWNER), { recursive: true });
    await writeFile(join(home, "agents", OWNER, "agent.json"), JSON.stringify({
      schemaVersion: 1, id: OWNER, name: "owner", kind: "human", defaultProjectId: "workspace",
    }), "utf8");
  }
  if (ai) {
    await mkdir(join(home, "agents", "ai-test"), { recursive: true });
    await writeFile(join(home, "agents", "ai-test", "agent.json"), JSON.stringify({
      schemaVersion: 1, id: "ai-test", name: "测试 Agent", kind: "ai", defaultProjectId: "workspace",
    }), "utf8");
  }
  if (legacy !== null) {
    await mkdir(join(home, "users", legacy), { recursive: true });
    await writeFile(join(home, "users", legacy, "user.json"),
      JSON.stringify({ id: legacy, name: "小明", createdAt: "2026-12-01T00:00:00Z" }), "utf8");
  }
  return home;
}

const cli = (args, home) => {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, LIFEOS_HOME: home },
    encoding: "utf8",
  });
  return { code: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
};

const outOf = (r) => JSON.parse(r.stdout);

test("CLI --help：打印用法 exit 0（改前：模块实例化即 SyntaxError）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-cli-help-"));
  try {
    const r = cli(["--help"], home);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /--scope=files\|runtime\|all/);
    assert.doesNotMatch(r.stderr, /SyntaxError/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("CLI --scope=files：改名 + LEGACY 指针 + 实体名继承，state/ 不创建", async () => {
  const home = await makeHome();
  try {
    const r = cli(["--scope=files", `--owner-id=${OWNER}`], home);
    assert.equal(r.code, 0, r.stderr);
    const out = outOf(r);
    assert.equal(out.scope, "files");
    assert.equal(out.ownerId, OWNER);
    assert.equal(out.users, "migrated");
    assert.equal(out.from, "xu");
    assert.equal(out.to, OWNER);
    assert.equal(out.entityNameInherited, true);
    assert.deepEqual(out.usersAfter, [OWNER], "users/ 只有 owner 目录（LEGACY-xu 是指针文件，不是目录）");
    assert.equal(existsSync(join(home, "users", "LEGACY-xu")), true, "LEGACY 指针在（回滚依据）");
    assert.deepEqual(out.leftover, []);
    assert.equal(out.runtime.stateAfter, false);

    assert.equal(existsSync(join(home, "state")), false, "files 段不创建 state/（Q5 判据）");
    const json = JSON.parse(await readFile(join(home, "users", OWNER, "user.json"), "utf8"));
    assert.equal(json.id, OWNER, "user.json.id 改写为注入的 ownerId");
    assert.equal(json.name, "小明", "name 保留");
    const entity = JSON.parse(await readFile(join(home, "agents", OWNER, "agent.json"), "utf8"));
    assert.equal(entity.name, "小明", "实体名继承（agent.json 是 git 跟踪的，归 files 段）");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("CLI --scope=files 不传 --owner-id：从 agents/<id>/agent.json（kind=human）解析", async () => {
  const home = await makeHome();
  try {
    assert.deepEqual(await findHumanOwnerIds(home), [OWNER], "文件侧唯一 human 实体");
    const r = cli(["--scope=files"], home);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(outOf(r).ownerId, OWNER);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("CLI --scope=files + 无对应 human 实体：拒绝（不查运行库）且不创建 state/", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-cli-nostate-"));
  try {
    const r = cli(["--scope=files", "--owner-id=u-test"], home);
    assert.notEqual(r.code, 0, "必须失败，不能把 users/ 改名到一个捏造的 id");
    assert.match(r.stderr, /files 模式不得访问运行库/);
    assert.equal(existsSync(join(home, "state")), false, "失败也不创建 state/");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("CLI --scope=files：迁移后出现第二个 u-* 目录 → 中止（不静默）", async () => {
  const home = await makeHome({ legacy: null });
  try {
    // 旧版本在空 state/ 下跑留下的形状：目标 owner 目录已存在，外加另一个 uuid 目录
    await mkdir(join(home, "users", OWNER), { recursive: true });
    await writeFile(join(home, "users", OWNER, "user.json"), JSON.stringify({ id: OWNER, name: "旧名" }), "utf8");
    await mkdir(join(home, "users", OTHER), { recursive: true });
    await writeFile(join(home, "users", OTHER, "user.json"), JSON.stringify({ id: OTHER, name: "另一个" }), "utf8");

    const r = cli(["--scope=files", `--owner-id=${OWNER}`], home);
    assert.equal(r.code, 1, "必须非零退出");
    assert.match(r.stderr, /第二个 owner 目录/);
    assert.match(r.stderr, new RegExp(OTHER), "报错点名多出来的目录");
    assert.equal(existsSync(join(home, "users", OTHER)), true, "中止不销毁现场");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("CLI --rollback：还原 xu 与 user.json.id、删除 LEGACY 指针", async () => {
  const home = await makeHome();
  try {
    assert.equal(cli(["--scope=files", `--owner-id=${OWNER}`], home).code, 0);
    const r = cli(["--rollback"], home);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(outOf(r), { rollback: true, reverted: "xu" });

    const json = JSON.parse(await readFile(join(home, "users", "xu", "user.json"), "utf8"));
    assert.equal(json.id, "xu", "id 还原");
    assert.equal(existsSync(join(home, "users", OWNER)), false, "目录已改回");
    assert.equal(existsSync(join(home, "users", "LEGACY-xu")), false, "指针已删");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("CLI --scope=runtime 无 state/：明确失败（不新建 owner、不创建 state/）", async () => {
  const home = await makeHome({ legacy: null });
  try {
    const r = cli(["--scope=runtime"], home);
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /state\/guest\.db/);
    assert.equal(existsSync(join(home, "state")), false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("CLI 参数错误：非法 --scope / --rollback 配 runtime → exit 2", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-cli-args-"));
  try {
    const bad = cli(["--scope=wat"], home);
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /--scope 只能是 files\|runtime\|all/);
    const conflict = cli(["--rollback", "--scope=runtime"], home);
    assert.equal(conflict.code, 2);
    assert.match(conflict.stderr, /--rollback 只回滚 files 段/);
    const unknown = cli(["--nope"], home);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /未知参数/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("护栏：files 段内 ensureOwnerUser / openGuestDb / storeFor 调用即 throw；退出后放行", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-cli-guard-"));
  process.env.LIFEOS_HOME = home;
  try {
    await withMigrationScope("files", async () => {
      assert.throws(() => ensureOwnerUser(), /files 模式不得访问运行库（ensureOwnerUser）/);
      assert.throws(() => openGuestDb(), /files 模式不得访问运行库（openGuestDb）/);
      assert.throws(() => storeFor("user"), /files 模式不得访问运行库（storeFor）/);
    });
    assert.equal(existsSync(join(home, "state")), false, "被护栏拦下的三件都没有创建 state/");

    // 复位：出了 files 段放行（openGuestDb 不写日志，避免清理期日志落盘竞态）
    assert.equal(activeMigrationScope(), undefined, "终点状态已复位");
    openGuestDb();
    assert.equal(existsSync(join(home, "state", "guest.db")), true, "复位后运行库可用");
  } finally {
    closeGuestDb();
    await rm(home, { recursive: true, force: true });
  }
});

test("库级 scope=files：不创建 state/、e1Backfilled=0、实体名继承", async () => {
  const home = await makeHome();
  process.env.LIFEOS_HOME = home;
  try {
    const result = await runIdentityMigration(home, { ownerId: OWNER, scope: "files" });
    assert.equal(result.scope, "files");
    assert.equal(result.ownerId, OWNER);
    assert.equal(result.status, "migrated");
    assert.equal(result.entityNameInherited, true);
    assert.equal(result.e1Backfilled, 0, "files 段整段跳过 phase 2");
    assert.deepEqual(result.leftover, []);
    assert.equal(existsSync(join(home, "state")), false);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("库级 scope=all：两段连续跑（E1 回填 + state/ 建立），与 files 段结果一致", async () => {
  const home = await makeHome({ ai: true });
  process.env.LIFEOS_HOME = home;
  try {
    const result = await runIdentityMigration(home, { ownerId: OWNER, scope: "all" });
    assert.equal(result.status, "migrated");
    assert.equal(result.e1Backfilled, 1, "唯一 ai 实体回填一行（human 0 行）");
    assert.equal(existsSync(join(home, "state", "guest.db")), true, "all 段会写运行库");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("CLI --scope=all（显式 owner-id）：两段连续跑，E1 回填 + state 建立", async () => {
  const home = await makeHome({ ai: true });
  try {
    const r = cli(["--scope=all", `--owner-id=${OWNER}`], home);
    assert.equal(r.code, 0, r.stderr);
    const out = outOf(r);
    assert.equal(out.users, "migrated", "files 段跑了");
    assert.equal(out.e1Backfilled, 1, "runtime 段跑了（唯一 ai 一行）");
    assert.equal(out.runtime.stateAfter, true);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("CLI --scope=runtime 不传 owner-id：读 state 里已有 owner（不新建、不猜）", async () => {
  const home = await makeHome({ legacy: null, ai: true });
  process.env.LIFEOS_HOME = home;
  try {
    const owner = ensureOwnerUser(); // 夹具：运行库里先有 owner（真机主区的形状）
    closeGuestDb();
    await flushLogs(); // 先把日志写盘，避免与清理竞态
    const r = cli(["--scope=runtime"], home);
    assert.equal(r.code, 0, r.stderr);
    const out = outOf(r);
    assert.equal(out.ownerId, owner.id);
    assert.equal(out.users, "not-run", "runtime-only 不跑 files 段");
    assert.equal(out.e1Backfilled, 1);
  } finally {
    closeGuestDb();
    await flushLogs();
    await rm(home, { recursive: true, force: true });
  }
});

test("T2b：pnpm entities:migrate 已注册（package.json scripts）", async () => {
  const pkg = JSON.parse(await readFile(join(process.cwd(), "package.json"), "utf8"));
  assert.equal(typeof pkg.scripts["entities:migrate"], "string");
  assert.match(pkg.scripts["entities:migrate"], /migrate-identity\.mjs/);
});

test("T2b CLI --dry-run：列清单且不写任何东西（目录/LEGACY/state 都不变）", async () => {
  const home = await makeHome();
  try {
    const r = cli(["--dry-run", `--owner-id=${OWNER}`], home);
    assert.equal(r.code, 0, r.stderr);
    const out = outOf(r);
    assert.equal(out.dryRun, true);
    assert.equal(out.ownerId, OWNER);
    assert.equal(out.users.action, "migrate");
    assert.equal(out.users.from, "xu");
    assert.ok(out.steps.some((step) => step.includes("users/xu")), JSON.stringify(out.steps));
    assert.ok(existsSync(join(home, "users", "xu")), "--dry-run 不得改名");
    assert.equal(existsSync(join(home, "users", "LEGACY-xu")), false, "--dry-run 不写指针");
    assert.equal(existsSync(join(home, "state")), false, "--dry-run 不碰 state/");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("T2b CLI --apply 幂等：首跑 migrated，再跑 nothing", async () => {
  const home = await makeHome();
  try {
    const first = cli(["--apply", `--owner-id=${OWNER}`], home);
    assert.equal(first.code, 0, first.stderr);
    assert.equal(outOf(first).users, "migrated");
    assert.equal(outOf(first).createdAtBackfilled, true, "T3：存量 human 的 createdAt 回填");
    const second = cli(["--apply", `--owner-id=${OWNER}`], home);
    assert.equal(second.code, 0, second.stderr);
    assert.equal(outOf(second).users, "skipped", "--apply 幂等（第二次 no-op）");
    assert.equal(JSON.parse(await readFile(join(home, "agents", OWNER, "agent.json"), "utf8")).createdAt, "2026-12-01T00:00:00Z");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("T2b 启动 WARN 判据：identityMigrationPending 未迁→true，迁完→false（纯读）", async () => {
  const home = await makeHome();
  process.env.LIFEOS_HOME = home;
  try {
    const before = await identityMigrationPending(home);
    assert.equal(before.pending, true);
    assert.deepEqual(before.dirs, ["xu"]);
    const preview = await previewIdentityMigration(home, { ownerId: OWNER, scope: "all" });
    assert.equal(preview.entity.willInheritName, true, "实体名是占位 owner → 将继承");
    assert.equal(preview.entity.willBackfillCreatedAt, true);
    assert.equal(existsSync(join(home, "users", "xu")), true, "preview 不改盘");
    await runIdentityMigration(home, { ownerId: OWNER, scope: "files" });
    const after = await identityMigrationPending(home);
    assert.equal(after.pending, false, "迁移完（users/ 只剩 ownerId）→ 不再 WARN");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("库级：home 与 LIFEOS_HOME 不一致 → 抛错（防迁 A 写 B）", async () => {
  const home = await makeHome();
  const other = await mkdtemp(join(tmpdir(), "lifeos-cli-other-"));
  process.env.LIFEOS_HOME = other;
  try {
    await assert.rejects(runIdentityMigration(home, { ownerId: OWNER }), /LIFEOS_HOME/);
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(other, { recursive: true, force: true });
  }
});
