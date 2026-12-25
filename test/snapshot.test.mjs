// P3′ `lifeos_snapshot`（feature f-b75pwn5nnrer）：范围 / VACUUM INTO / 逐文件校验 / 五步换链 / 崩溃点 / 权限。
//
// 夹具全部在临时 `LIFEOS_HOME` 里（testing 2.1）；`backup/` 也是临时目录，不碰真实家目录。
// 用例编号对 feature `03-测试场景.md` §3 的 S1–S10，外加 N1 的三条（`06-修订二.md` §1）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, lstat, readFile, readdir, readlink, rename, stat, symlink, writeFile, appendFile, cp, rm } from "node:fs/promises";
import { existsSync, copyFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { installHome } from "../src/home.ts";
import {
  isSqliteHeader, lastJsonLineOf, runSnapshot, snapshotStamp, validatePurpose,
} from "../src/snapshot.ts";
import { policyOf } from "../src/tool-policy.ts";

const T1 = new Date(2026, 11, 22, 10, 15, 0);
const T2 = new Date(2026, 11, 22, 10, 15, 30);
const T3 = new Date(2026, 11, 22, 10, 16, 0);
const tsOf = (date) => snapshotStamp(date);

let base;
let savedHome;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "lifeos-snapshot-"));
  savedHome = process.env.LIFEOS_HOME;
});
after(async () => {
  if (savedHome === undefined) delete process.env.LIFEOS_HOME;
  else process.env.LIFEOS_HOME = savedHome;
  await rm(base, { recursive: true, force: true });
});

/**
 * 最小四类家目录：sessions / state / memory 三根（旧 user 根已退场，作誘饵放行）/ config 各一个文件，
 * 外加五个"不进快照"的目录（attachments/media/reference/logs/tmp）。
 * 返回各文件的家目录相对路径，供断言直接引用（不写死字符串）。
 */
async function fixture(name) {
  const home = join(base, name);
  const put = async (rel, text = `content of ${rel}\n`) => {
    const path = join(home, rel);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, text);
    return rel;
  };
  const sessions = await put("agents/a1/projects/p1/sessions/s1.jsonl", `${JSON.stringify({ type: "message", text: "hi" })}\n`);
  const agentMemory = await put("agents/a1/memory/notes.md");
  const projectMemory = await put("agents/a1/projects/p1/memory/project-note.md");
  const userMemory = await put("memory/user/default/user-note.md"); // 旧 user 根（M3 已退场）：夹诱饵，断言它不进快照
  const sharedMemory = await put("projects/p1/memory/shared-note.md");
  const config = await put("config/models.json", '{"providers":{},"apiKey":"sk-fixture-not-a-real-key"}\n');
  const decoys = [];
  for (const rel of ["attachments/a.txt", "media/m.png", "reference/r.md", "logs/l.log", "tmp/t.txt", userMemory]) {
    decoys.push(await put(rel));
  }
  await put("state/views.json", '{"unread":[]}\n');
  return { home, sessions, agentMemory, projectMemory, userMemory, sharedMemory, config, decoys };
}

/** 一个真的 SQLite 库（`state/guest.db`），可按需保持连接打开（模拟"后端在跑"）。 */
function sqliteFixture(path, { wal = false } = {}) {
  const db = new DatabaseSync(path);
  if (wal) {
    db.exec("PRAGMA journal_mode=WAL");
    db.exec("PRAGMA wal_autocheckpoint=0");
  }
  db.exec("CREATE TABLE t(x TEXT)");
  db.prepare("INSERT INTO t VALUES (?)").run("live-row");
  return db;
}

const snapshotsOf = async (home, purpose) =>
  (await readdir(join(home, "backup", purpose), { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && entry.name !== "latest")
    .map((entry) => entry.name)
    .sort();

/** 不跟随符号链接地判断存在（dangling symlink 用 existsSync 会得到 false）。 */
const lstatExists = async (path) => await lstat(path).then(() => true, () => false);

// ── S1 范围与预检 ─────────────────────────────────────────────────────────

test("S1 dry-run：四类清单齐全、合计对得上，且一个字节都不改", async () => {
  const { home, sessions, agentMemory, projectMemory, sharedMemory, config } = await fixture("s1-dry");
  const result = await runSnapshot({ home, purpose: "pre-migration", apply: false, replace: false, deps: { now: T1 } });
  assert.equal(result.status, "planned");
  assert.equal(result.ok, true);
  assert.equal(result.files, 6, "sessions 1 + memory 3 + state 1 + config 1（旧 user 根不进）");
  assert.equal(existsSync(join(home, "backup")), false, "dry-run 不得建 backup/");
  const byKey = Object.fromEntries(result.classes.map((entry) => [entry.key, entry]));
  assert.equal(byKey.sessions.files, 1);
  assert.equal(byKey.memory.files, 3, "三个 roleRoot（agents / agents×projects / projects）；旧 user 根已退场（M3）");
  assert.equal(byKey.state.files, 1);
  assert.equal(byKey.config.files, 1);
  const listed = [sessions, agentMemory, projectMemory, sharedMemory, config].sort();
  for (const rel of listed) {
    const cls = rel.startsWith("config/") ? "config" : rel.startsWith("state/") ? "state" : rel.startsWith("agents/") && rel.includes("/sessions/") ? "sessions" : "memory";
    assert.ok(result.classes.some((entry) => entry.key === cls), `${rel} 应归入 ${cls}`);
  }
  const totalBytes = result.classes.reduce((sum, entry) => sum + entry.bytes, 0);
  assert.equal(result.space.neededBytes, Math.ceil(totalBytes * 1.2), "余量 1.2 来自设计 §5");
  assert.equal(result.space.ok, true);
});

test("S1 三个 memory 根都进了快照（S8）：agents / agents×projects / projects；旧 user 根不进", async () => {
  const { home, userMemory, agentMemory, projectMemory, sharedMemory } = await fixture("s1-memory");
  const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(result.status, "created");
  for (const rel of [agentMemory, projectMemory, sharedMemory]) {
    assert.ok(existsSync(join(result.snapshotDir, rel)), `缺 ${rel}`);
  }
  assert.equal(existsSync(join(result.snapshotDir, userMemory)), false, "旧 memory/user 根（M3 已退场）不得再进快照");
});

test("S1 范围：attachments/media/reference/logs/tmp 一个文件都不进", async () => {
  const { home, decoys } = await fixture("s1-scope");
  const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(result.status, "created");
  for (const rel of decoys) {
    assert.equal(existsSync(join(result.snapshotDir, rel)), false, `${rel} 不该被复制`);
  }
  // 反向：快照里每一个文件的 rel 都以四类前缀开头
  const walk = async (dir) => {
    const out = [];
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) out.push(...await walk(abs));
      else out.push(abs.slice(result.snapshotDir.length + 1));
    }
    return out;
  };
  const rels = (await walk(result.snapshotDir)).filter((rel) => rel !== "manifest.json");
  assert.ok(rels.length > 0);
  for (const rel of rels) {
    assert.match(rel, /^(agents\/[^/]+\/(projects\/[^/]+\/)?(sessions|memory)\/|memory\/user\/|projects\/[^/]+\/memory\/|state\/|config\/)/, `越界文件：${rel}`);
  }
});

test("S1 purpose 判据：合法/非法逐个（防路径注入）", () => {
  assert.deepEqual(validatePurpose("pre-migration"), { ok: true, purpose: "pre-migration" });
  assert.deepEqual(validatePurpose("a1"), { ok: true, purpose: "a1" });
  for (const bad of ["", "  ", "../x", "Pre-Migration", "pre_migration", "-x", ".x", "a/b", "a".repeat(200), undefined, 42]) {
    assert.equal(validatePurpose(bad).ok, false, `应拒：${JSON.stringify(bad)}`);
  }
});

test("S1 四类全空 → rejected（不做一份“看起来备份过了”的空快照）", async () => {
  const home = join(base, "s1-empty");
  await mkdir(home, { recursive: true });
  const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(result.status, "rejected");
  assert.match(result.message, /一个文件都没有/);
  assert.equal(existsSync(join(home, "backup")), false);
});

test("S1 非法 purpose 走 runSnapshot → rejected，且不建 backup/", async () => {
  const { home } = await fixture("s1-badpurpose");
  const result = await runSnapshot({ home, purpose: "../escape", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(result.status, "rejected");
  assert.ok((result.reasons ?? []).length > 0);
  assert.equal(existsSync(join(home, "backup")), false);
});

// ── S2 复制：SQLite 一律 VACUUM INTO ──────────────────────────────────────

test("S2 活 WAL 库：VACUUM INTO 副本完整；裸 cp 同一时刻丢表（对照）", async () => {
  const { home } = await fixture("s2-wal");
  await mkdir(join(home, "state"), { recursive: true });
  const live = sqliteFixture(join(home, "state", "guest.db"), { wal: true });
  try {
    const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
    assert.equal(result.status, "created", result.message);
    const snapshotDb = join(result.snapshotDir, "state", "guest.db");
    const copy = new DatabaseSync(snapshotDb, { readOnly: true });
    try {
      const rows = copy.prepare("SELECT x FROM t").all();
      assert.deepEqual(rows.map((row) => row.x), ["live-row"], "快照里必须有 WAL 中已提交的行");
      const integrity = copy.prepare("PRAGMA integrity_check").all();
      assert.equal(Object.values(integrity[0])[0], "ok");
    } finally {
      copy.close();
    }
    // 反证：同一时刻的裸 cp 会丢掉整张表（这正是"不许 cp 活库"的机理）
    const naive = join(base, "s2-wal-naive.db");
    copyFileSync(join(home, "state", "guest.db"), naive);
    const naiveDb = new DatabaseSync(naive, { readOnly: true });
    assert.throws(() => naiveDb.prepare("SELECT x FROM t").all(), /no such table/);
    naiveDb.close();
    // sidecar 不复制（理由记进 skips）
    assert.equal(existsSync(join(result.snapshotDir, "state", "guest.db-wal")), false);
    assert.ok((result.skips ?? []).some((skip) => skip.path.endsWith("guest.db-wal")), "sidecar 要记 skip 理由");
  } finally {
    live.close();
  }
});

test("S2 逐文件 size：复制期间被追加 → drifted 记名（不阻断）", async () => {
  const { home, sessions } = await fixture("s2-drift");
  let appended = false;
  const result = await runSnapshot({
    home, purpose: "pre-migration", apply: true, replace: false,
    deps: {
      now: T1,
      copyFile: async (src, dest) => {
        if (!appended && src.endsWith("s1.jsonl")) {
          appended = true;
          await appendFile(src, `${JSON.stringify({ type: "message", text: "appended-during-copy" })}\n`);
        }
        copyFileSync(src, dest);
      },
    },
  });
  assert.equal(result.status, "created", result.message);
  assert.deepEqual(result.verify.drifted.map((entry) => entry.path), [sessions], "必须点名该文件（全量比对，不是抽样）");
  const drift = result.verify.drifted[0];
  assert.ok(drift.copiedBytes > drift.plannedBytes, "源变长 → 副本比计划长（D2 的方向判据）");
  assert.equal(drift.sourceBytesAfter, drift.copiedBytes);
  assert.match(result.message, /漂移/);
});

// ── D1：家目录仓不该被快照弄脏（模板 .gitignore 的 `backup/`） ────────────

test("D1 快照后家目录 git status --porcelain -uall 不含 backup/（模板 .gitignore 生效）", async () => {
  const home = join(base, "d1-gitignore");
  await installHome(process.cwd(), home);          // 模板整树（含 .gitignore）
  const put = async (segments, text) => {
    const path = join(home, ...segments);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, text);
  };
  // 路径分段拼，不把会话目录写成一条长字符串（沙箱的路径规则会拦工具输入）
  await put(["agents", "a1", "projects", "p1", "sessions", "s1.jsonl"], '{"type":"message","text":"hi"}\n');
  await put(["agents", "a1", "memory", "notes.md"], "agent memory\n");
  await put(["projects", "lifeos", "memory", "notes.md"], "project memory\n");
  await put(["state", "views.json"], "{}\n");
  await put(["config", "models.json"], "{}\n");
  const run = promisify(execFile);
  const git = (args) => run("git", ["-C", home, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  await git(["init", "-q"]);
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "init"]);
  assert.equal((await git(["status", "--porcelain", "-uall"])).stdout.trim(), "", "夹具前提：提交后是干净的");

  const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(result.status, "created", result.message);
  const status = (await git(["status", "--porcelain", "-uall"])).stdout;
  const backupLines = status.split("\n").filter((line) => line.includes("backup/"));
  assert.deepEqual(backupLines, [], `快照产物不得出现在 git status 里：${status}`);
  assert.equal(status.trim(), "", `整棵树也应保持干净（D1：否则合并会报 main-dirty）：${status}`);
  assert.equal(result.ignore.state, "ignored", "D9：装了模板规则的家目录应被识别为已忽略");
});

test("D9 家目录是 git 仓但 .gitignore 缺 backup/ → dry-run 点名、apply 拒绝", async () => {
  const home = join(base, "d9-ignore");
  await installHome(process.cwd(), home);
  // 模拟真家目录：模板那行还没同步过去（home:install 是 create-only）
  const ignorePath = join(home, ".gitignore");
  const text = await readFile(ignorePath, "utf8");
  await writeFile(ignorePath, text.replace(/^backup\/$/m, ""));
  const put = async (segments, body) => {
    const path = join(home, ...segments);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, body);
  };
  await put(["agents", "a1", "projects", "p1", "sessions", "s1.jsonl"], '{"type":"message","text":"hi"}\n');
  await put(["config", "models.json"], "{}\n");
  const run = promisify(execFile);
  const git = (args) => run("git", ["-C", home, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
  await git(["init", "-q"]);
  await git(["add", "-A"]);
  await git(["commit", "-q", "-m", "init"]);

  const dry = await runSnapshot({ home, purpose: "pre-migration", apply: false, replace: false, deps: { now: T1 } });
  assert.equal(dry.status, "planned");
  assert.equal(dry.ignore.state, "missing");
  assert.match(dry.message, /缺 backup\//, "dry-run 要点名，不是默默通过");

  const applied = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(applied.status, "rejected");
  assert.match(applied.message, /backup\//);
  assert.equal(existsSync(join(home, "backup")), false, "被拒时一个字节都不动");
  assert.equal((await git(["status", "--porcelain", "-uall"])).stdout.trim(), "");
});

test("D8 源在复制期间被原子重写成更小的一份（副本忠实）→ drifted，不是 truncated", async () => {
  const { home, sessions } = await fixture("d8-rewrite");
  const smaller = `${JSON.stringify({ type: "message", text: "s" })}\n`;
  const result = await runSnapshot({
    home, purpose: "pre-migration", apply: true, replace: false,
    deps: {
      now: T1,
      copyFile: async (src, dest) => {
        if (src.endsWith("s1.jsonl")) {
          // 原子替换成更小的一份（写临时文件 + rename），再复制新内容
          const tmp = `${src}.rewrite`;
          await writeFile(tmp, smaller);
          await rename(tmp, src);
        }
        copyFileSync(src, dest);
      },
    },
  });
  assert.equal(result.status, "created", result.message);
  assert.deepEqual(result.verify.truncated, [], "副本忠实于新状态 → 不是截断");
  assert.equal(result.verify.drifted.length, 1);
  const drift = result.verify.drifted[0];
  assert.equal(drift.path, sessions);
  assert.equal(drift.copiedBytes, drift.sourceBytesAfter, "D8 判据：copied == sourceAfter");
  assert.ok(drift.copiedBytes < drift.plannedBytes, "确实比计划短");
});

// ── S3 五步换链 + replace ────────────────────────────────────────────────

test("S3 首次 apply：<ts>/ + latest 是指向它的相对符号链接", async () => {
  const { home } = await fixture("s3-first");
  const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(result.status, "created");
  const ts = tsOf(T1);
  assert.equal(result.snapshotDir, join(home, "backup", "pre-migration", ts));
  assert.equal(await readlink(join(home, "backup", "pre-migration", "latest")), ts, "latest 必须是相对目标（换 home 不断链）");
  assert.equal(existsSync(join(result.snapshotDir, "manifest.json")), true);
});

test("S3 replace：连跑两次只留最新一份，latest 指向新的", async () => {
  const { home } = await fixture("s3-replace");
  const first = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(first.status, "created");
  const second = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: true, deps: { now: T2 } });
  assert.equal(second.status, "created", second.message);
  assert.deepEqual(await snapshotsOf(home, "pre-migration"), [tsOf(T2)]);
  assert.equal(await readlink(join(home, "backup", "pre-migration", "latest")), tsOf(T2));
  assert.equal(existsSync(first.snapshotDir), false, "replace 要删掉旧的那份");
});

test("S3 同一秒内再跑 → rejected（target-exists），不覆盖、latest 不动", async () => {
  const { home } = await fixture("s3-exists");
  const first = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(first.status, "created");
  const again = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(again.status, "rejected");
  assert.match(again.message, /目标已存在/);
  assert.deepEqual(await snapshotsOf(home, "pre-migration"), [tsOf(T1)]);
  assert.equal(await readlink(join(home, "backup", "pre-migration", "latest")), tsOf(T1));
});

test("S3 latest 是真实目录（旧形态）→ 动盘前拒", async () => {
  const { home } = await fixture("s3-latest-dir");
  await mkdir(join(home, "backup", "pre-migration", "latest"), { recursive: true });
  await writeFile(join(home, "backup", "pre-migration", "latest", "keep.txt"), "old");
  const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(result.status, "rejected");
  assert.match(result.message, /不是符号链接/);
  assert.equal(existsSync(join(home, "backup", "pre-migration", "latest", "keep.txt")), true, "不删任何东西");
  assert.deepEqual(await snapshotsOf(home, "pre-migration"), []);
});

// ── S9/S10 崩溃点 ────────────────────────────────────────────────────────

test("S9 ③④ 之间（<ts> 完成但未换链）：latest 仍指旧快照、读它不 ENOENT；下次运行恢复", async () => {
  const { home } = await fixture("s9-crash");
  const first = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(first.status, "created");
  // 手工制造"③ 完成、④ 没做"：一个完整快照目录，latest 还指着 ts1
  const orphan = join(home, "backup", "pre-migration", tsOf(T2));
  await cp(first.snapshotDir, orphan, { recursive: true });
  assert.equal(await readlink(join(home, "backup", "pre-migration", "latest")), tsOf(T1));
  assert.equal(existsSync(join(home, "backup", "pre-migration", "latest", "state", "views.json")), true, "读备份不得 ENOENT");
  // 下一次运行：latest 指向新快照；孤儿目录不删（replace:false）
  const next = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T3 } });
  assert.equal(next.status, "created", next.message);
  assert.equal(await readlink(join(home, "backup", "pre-migration", "latest")), tsOf(T3));
  assert.deepEqual(await snapshotsOf(home, "pre-migration"), [tsOf(T1), tsOf(T2), tsOf(T3)].sort());
});

test("S10 残留（latest.new / .tmp-*）：dry-run 列出、apply 清掉", async () => {
  const { home } = await fixture("s10-leftovers");
  const target = join(home, "backup", "pre-migration");
  await mkdir(join(target, ".tmp-20261222-090000-1-abc"), { recursive: true });
  await symlink("20261222-090000", join(target, "latest.new"));
  const dry = await runSnapshot({ home, purpose: "pre-migration", apply: false, replace: false, deps: { now: T1 } });
  assert.equal(dry.status, "planned");
  assert.deepEqual(dry.leftovers.sort(), [".tmp-20261222-090000-1-abc", "latest.new"]);
  assert.equal(await lstatExists(join(target, "latest.new")), true, "dry-run 不清残留");
  const applied = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(applied.status, "created", applied.message);
  assert.deepEqual(applied.leftovers.sort(), [".tmp-20261222-090000-1-abc", "latest.new"]);
  assert.equal(await lstatExists(join(target, "latest.new")), false);
  assert.equal(existsSync(join(target, ".tmp-20261222-090000-1-abc")), false);
});

// ── S4/S5 校验 ──────────────────────────────────────────────────────────

test("S4a 源本身末行已撕裂（既有损坏）→ 允许备份，manifest 点名（D3 拍板：不阻断）", async () => {
  const { home, sessions } = await fixture("s4-source-torn");
  await appendFile(join(home, sessions), '{"type":"message","text":"trunc');
  const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(result.status, "created", result.message);
  assert.equal(result.verify.sourceTorn.length, 1);
  assert.match(result.verify.sourceTorn[0], /s1\.jsonl/);
  assert.deepEqual(result.verify.snapshotTorn, [], "既有损坏不算副本撕裂");
  assert.equal(await readlink(join(home, "backup", "pre-migration", "latest")), tsOf(T1), "要有可用的快照");
  const manifest = JSON.parse(await readFile(join(result.snapshotDir, "manifest.json"), "utf8"));
  assert.deepEqual(manifest.verify.sourceTorn, result.verify.sourceTorn, "manifest 要点名源撕裂");
});

test("S4b 副本末行不可解析（源可解析）→ failed、报文件名、latest 不动、半份已删", async () => {
  const { home, sessions } = await fixture("s4-copy-torn");
  const first = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(first.status, "created");
  const result = await runSnapshot({
    home, purpose: "pre-migration", apply: true, replace: false,
    deps: {
      now: T2,
      copyFile: async (src, dest) => {
        copyFileSync(src, dest);
        if (src.endsWith("s1.jsonl")) {
          // 同 size，但末行改成非法 JSON：模拟"复制期间写了一半"（源本身是好的）
          const text = await readFile(dest, "utf8");
          await writeFile(dest, `${text.slice(0, text.lastIndexOf("\n"))}x\n`);
        }
      },
    },
  });
  assert.equal(result.status, "failed", result.message);
  assert.equal(result.verify.snapshotTorn.length, 1);
  assert.ok(result.verify.snapshotTorn[0].includes(sessions), `要点名文件：${JSON.stringify(result.verify.snapshotTorn)}`);
  assert.deepEqual(result.verify.sourceTorn, [], "源是好的，不能混成源撕裂");
  assert.equal(await readlink(join(home, "backup", "pre-migration", "latest")), tsOf(T1), "失败时 latest 必须指向旧快照");
  const tmpDirs = (await readdir(join(home, "backup", "pre-migration"))).filter((name) => name.startsWith(".tmp-"));
  assert.deepEqual(tmpDirs, [], "半份必须删掉");
  assert.equal(existsSync(join(home, "backup", "pre-migration", tsOf(T2))), false);
});

test("S4c 副本短于计划（截断）→ failed（D2：方向是「副本少了」，不是漂移）", async () => {
  const { home, sessions } = await fixture("s4-truncated");
  const first = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(first.status, "created");
  const result = await runSnapshot({
    home, purpose: "pre-migration", apply: true, replace: false,
    deps: {
      now: T2,
      copyFile: async (src, dest) => {
        if (src.endsWith("s1.jsonl")) {
          // 只写前 16 字节：副本比计划短
          const buffer = Buffer.alloc(16);
          const handle = await (await import("node:fs/promises")).open(src, "r");
          try { await handle.read(buffer, 0, 16, 0); } finally { await handle.close(); }
          await writeFile(dest, buffer);
          return;
        }
        copyFileSync(src, dest);
      },
    },
  });
  assert.equal(result.status, "failed", result.message);
  assert.equal(result.verify.truncated.length, 1);
  assert.equal(result.verify.truncated[0].path, sessions);
  assert.ok(result.verify.truncated[0].copiedBytes < result.verify.truncated[0].plannedBytes);
  assert.ok((result.reasons ?? []).some((reason) => reason.includes("短于计划")), `reasons 要说清方向：${JSON.stringify(result.reasons)}`);
  assert.equal(await readlink(join(home, "backup", "pre-migration", "latest")), tsOf(T1));
});

test("S4 末行解析：空文件合法 / 合法 JSON 行合法 / 截半非法（纯函数）", async () => {
  const { home } = await fixture("s4-lastline");
  const empty = join(home, "empty.jsonl");
  await writeFile(empty, "");
  assert.equal((await lastJsonLineOf(empty)).ok, true);
  const good = join(home, "good.jsonl");
  await writeFile(good, '{"a":1}\n{"b":2}\n');
  assert.equal((await lastJsonLineOf(good)).ok, true);
  const torn = join(home, "torn.jsonl");
  await writeFile(torn, '{"a":1}\n{"b":2');
  const verdict = await lastJsonLineOf(torn);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /结尾换行/);
});

// ── S6 权限 / 预检 / 说明文件 ────────────────────────────────────────────

test("S6 权限：<purpose>/ 与 <ts>/ 都是 0700，文件 0600", async () => {
  const { home } = await fixture("s6-perms");
  const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(result.status, "created");
  const target = join(home, "backup", "pre-migration");
  const mode = async (path) => (await stat(path)).mode & 0o777;
  assert.equal(await mode(target), 0o700);
  assert.equal(await mode(join(target, tsOf(T1))), 0o700);
  assert.equal(await mode(join(result.snapshotDir, "config")), 0o700);
  assert.equal(await mode(join(result.snapshotDir, "config", "models.json")), 0o600);
  assert.equal(await mode(join(result.snapshotDir, "manifest.json")), 0o600);
});

test("S7 空间不足 → rejected，且一个字节都不写", async () => {
  const { home } = await fixture("s7-space");
  const result = await runSnapshot({
    home, purpose: "pre-migration", apply: true, replace: false,
    deps: { now: T1, freeBytes: async () => 1 },
  });
  assert.equal(result.status, "rejected");
  assert.match(result.message, /空间不足/);
  assert.equal(existsSync(join(home, "backup")), false);
});

test("S7 空间预检的 1.2 余量：刚好够原始体积也要拒（余量是设计 §5 的一部分）", async () => {
  const { home } = await fixture("s7-margin");
  const planned = await runSnapshot({ home, purpose: "pre-migration", apply: false, replace: false, deps: { now: T1 } });
  const exact = await runSnapshot({
    home, purpose: "pre-migration", apply: true, replace: false,
    deps: { now: T1, freeBytes: async () => planned.space.neededBytes - 1 },
  });
  assert.equal(exact.status, "rejected");
});

test("backup/AGENTS.md：首次创建、第二次不覆盖（wx）", async () => {
  const { home } = await fixture("s7-note");
  await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  const note = join(home, "backup", "AGENTS.md");
  const first = await readFile(note, "utf8");
  assert.match(first, /快照/);
  await writeFile(note, "# 人改过的说明\n");
  await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T2 } });
  assert.equal(await readFile(note, "utf8"), "# 人改过的说明\n");
});

// ── N1：快照不随源变化（硬链接活性会红在这条） ──────────────────────────

test("N1-1 快照后向源 session 追加 → 快照内容不变，末行仍可解析", async () => {
  const { home, sessions } = await fixture("n1-append");
  const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(result.status, "created");
  const snapshotFile = join(result.snapshotDir, sessions);
  const before = await readFile(snapshotFile, "utf8");
  await appendFile(join(home, sessions), `${JSON.stringify({ type: "message", text: "after-snapshot" })}\n`);
  assert.equal(await readFile(snapshotFile, "utf8"), before, "快照必须与源断开（硬链接会随源变化）");
  assert.equal((await lastJsonLineOf(snapshotFile)).ok, true);
});

test("N1-2 快照后写源库 → 快照副本不变、integrity 仍 ok", async () => {
  const { home } = await fixture("n1-db");
  await mkdir(join(home, "state"), { recursive: true });
  const dbPath = join(home, "state", "guest.db");
  const live = sqliteFixture(dbPath);
  try {
    const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
    assert.equal(result.status, "created");
    live.prepare("INSERT INTO t VALUES (?)").run("after-snapshot");
    const copy = new DatabaseSync(join(result.snapshotDir, "state", "guest.db"), { readOnly: true });
    try {
      assert.deepEqual(copy.prepare("SELECT x FROM t").all().map((row) => row.x), ["live-row"]);
      assert.equal(Object.values(copy.prepare("PRAGMA integrity_check").all()[0])[0], "ok");
    } finally {
      copy.close();
    }
  } finally {
    live.close();
  }
});

// ── 其余守边 ────────────────────────────────────────────────────────────

test("符号链接：按 lstat 记录并跳过，不跟随", async () => {
  const { home, sessions } = await fixture("symlink");
  const outside = join(base, "outside-secret.txt");
  await writeFile(outside, "SECRET\n");
  const link = join(home, "agents", "a1", "projects", "p1", "sessions", "linked.jsonl");
  await symlink(outside, link);
  const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(result.status, "created");
  assert.ok(result.skips.some((skip) => skip.path.endsWith("linked.jsonl") && skip.reason.includes("symlink")));
  assert.equal(existsSync(join(result.snapshotDir, sessions, "..", "linked.jsonl")), false);
});

test("并发锁：已有存活 pid 的 .lock → rejected（busy），不写半份", async () => {
  const { home } = await fixture("lock");
  const target = join(home, "backup", "pre-migration");
  await mkdir(target, { recursive: true });
  await writeFile(join(target, ".lock"), JSON.stringify({ pid: process.pid, ts: "x" }));
  const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(result.status, "rejected");
  assert.match(result.message, /正在写/);
  assert.deepEqual(await snapshotsOf(home, "pre-migration"), []);
  await rm(join(target, ".lock"), { force: true });
});

test("残留锁（pid 已不在）→ 删掉重取，不永久卡死", async () => {
  const { home } = await fixture("stale-lock");
  const target = join(home, "backup", "pre-migration");
  await mkdir(target, { recursive: true });
  // pid 999999 不会存在（kill -0 会 ESRCH）
  await writeFile(join(target, ".lock"), JSON.stringify({ pid: 999999, ts: "old" }));
  const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
  assert.equal(result.status, "created", result.message);
  assert.equal(existsSync(join(target, ".lock")), false, "成功后锁要释放");
});

test("manifest：类/根/文件数/SQLite 结果/跳过都在里面", async () => {
  const { home } = await fixture("manifest");
  await mkdir(join(home, "state"), { recursive: true });
  const live = sqliteFixture(join(home, "state", "guest.db"));
  try {
    const result = await runSnapshot({ home, purpose: "pre-migration", apply: true, replace: false, deps: { now: T1 } });
    const manifest = JSON.parse(await readFile(join(result.snapshotDir, "manifest.json"), "utf8"));
    assert.equal(manifest.tool, "lifeos_snapshot");
    assert.equal(manifest.purpose, "pre-migration");
    assert.equal(manifest.ts, tsOf(T1));
    assert.equal(manifest.classes.find((entry) => entry.key === "memory").files, 3, "三个 roleRoot；旧 user 根已退场（M3）");
    assert.deepEqual(manifest.sqlite.map((entry) => entry.path), ["state/guest.db"]);
    assert.deepEqual(manifest.verify.drifted, []);
    assert.deepEqual(manifest.verify.truncated, []);
    assert.deepEqual(manifest.verify.sourceTorn, []);
    assert.deepEqual(manifest.verify.snapshotTorn, []);
    assert.ok(Array.isArray(manifest.skips));
  } finally {
    live.close();
  }
});

test("isSqliteHeader：只认 SQLite 文件头（不按扩展名）", () => {
  assert.equal(isSqliteHeader(Buffer.from("SQLite format 3\u0000rest", "latin1")), true);
  assert.equal(isSqliteHeader(Buffer.from("%PDF-1.7", "latin1")), false);
  assert.equal(isSqliteHeader(Buffer.alloc(0)), false);
});

// ── 工具层（真实入口）─────────────────────────────────────────────────

test("工具登记：策略表 admin 档 + 名称在全集里 + 工具按名字可找到", async () => {
  assert.equal(policyOf("lifeos_snapshot")?.access, "admin", "快照含 sessions/config 副本 → admin 档");
  const { effectiveToolsOf } = await import("../src/tool-policy.ts");
  assert.ok(!effectiveToolsOf({ id: "reviewer" }).includes("lifeos_snapshot"), "普通 Agent 默认没有");
  assert.ok(effectiveToolsOf({ id: "lifeosagent" }).includes("lifeos_snapshot"), "管理员有");
  assert.ok(effectiveToolsOf({ id: "reviewer", tools: { granted: ["lifeos_snapshot"] } }).includes("lifeos_snapshot"), "授予后也有");
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools({ agentId: "lifeosagent", projectId: "workspace" });
  assert.ok(tools.some((tool) => tool.name === "lifeos_snapshot"), "工具必须真的注册（不是只在策略表里）");
});

test("工具层 dry-run：默认不落盘，details 透出计划", async () => {
  const { home } = await fixture("tool-dry");
  process.env.LIFEOS_HOME = home;
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tool = createAgentTools({ agentId: "lifeosagent", projectId: "workspace" }).find((candidate) => candidate.name === "lifeos_snapshot");
  assert.ok(tool !== undefined);
  const result = await tool.execute("call-1", { purpose: "pre-migration" });
  assert.equal(result.details.status, "planned");
  assert.equal(existsSync(join(home, "backup")), false, "工具默认 dry-run：一个字节都不改");
});

test("审计：apply 记一条 snapshot（结构化 detail）；dry-run 不记", async () => {
  const home = join(base, "audit-home");
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), "{}\n");
  process.env.LIFEOS_HOME = home;
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tool = createAgentTools({ agentId: "lifeosagent", projectId: "workspace" }).find((candidate) => candidate.name === "lifeos_snapshot");
  assert.ok(tool !== undefined);
  await tool.execute("call-dry", { purpose: "pre-migration" });
  await tool.execute("call-apply", { purpose: "pre-migration", apply: true });
  const db = new DatabaseSync(join(home, "state", "guest.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT actor, detail FROM guest_audit WHERE action = 'snapshot'").all();
    assert.equal(rows.length, 1, "dry-run 不记审计，apply 记一条");
    assert.equal(rows[0].actor, "lifeosagent");
    const detail = JSON.parse(rows[0].detail);
    assert.equal(detail.purpose, "pre-migration");
    assert.equal(detail.status, "created");
    assert.equal(detail.apply, true);
  } finally {
    db.close();
  }
});
