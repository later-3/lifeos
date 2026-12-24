// P4′+P5′ `lifeos_reclaim`（feature f-b75pwn5nnrer）：--report 只读采集 + 三 scope 回收。
//
// 用例编号对齐 feature `03-测试场景.md` §4 的 R1–R10（不是 04-plan）。该表之外的分三类：
//   S11（§3 快照组）：latest 目标禁删；b/c 后缀 = 同一验收的第二个/第三个形态；
//   N（补充场景）：中文路径 / 解析器 / 竞态 / 审计 / 工具层 / 夹具自检。
// 活性（feature R10 的形态；变异见 Task 的 log.md）：
//   A-R1 让 tmp 判据接受"无日期段" → R2 必红
//   A-R2 把 latest 目标从禁删里拿掉 → S11 必红
//   A-K  把 per-purpose K 改成全局预算 → R3b 必红
//   A-D2 末行改回无条件打数字 → R8b 必红
//   A-L  删前不再复核 latest → N11 必红
//
// 夹具全在临时 `LIFEOS_HOME`（testing 2.1）；rehearsal 的兄弟目录也落在临时 base 里，不碰真实家目录。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmod, lstat, lutimes, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  RECLAIM_SCOPES, SCOPE_ENUM_CONTRACT, planReclaim, parseDateSegment, parseSnapshotSegment,
  reclaimAuditDetail, runReclaim, validateReclaimRequest,
} from "../src/reclaim.ts";
import { effectiveToolsOf, policyOf } from "../src/tool-policy.ts";

const DAY_MS = 86_400_000;
const NOW = new Date("2026-12-22T12:00:00Z");

let base;
let savedHome;

before(async () => {
  base = await mkdtemp(join(tmpdir(), "lifeos-reclaim-"));
  savedHome = process.env.LIFEOS_HOME;
});
after(async () => {
  if (savedHome === undefined) delete process.env.LIFEOS_HOME;
  else process.env.LIFEOS_HOME = savedHome;
  await rm(base, { recursive: true, force: true });
});

const pad = (value, width = 2) => String(value).padStart(width, "0");

/** 每个用例一个独立家目录：`<base>/<name>/home`（rehearsal 的兄弟目录就在 `<base>/<name>/` 下）。 */
async function freshHome(name, { withTmp = false, withBackup = false } = {}) {
  const home = join(base, name, "home");
  await mkdir(home, { recursive: true });
  if (withTmp) await mkdir(join(home, "tmp"), { recursive: true });
  if (withBackup) await mkdir(join(home, "backup"), { recursive: true });
  return home;
}

async function put(path, text = "content\n") {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

/** 把整棵树（含目录）的 mtime 设成 `days` 天前——年龄判据看"最迟写入"，文件与目录都要老。 */
async function ageTree(root, days) {
  const when = new Date(NOW.getTime() - days * DAY_MS);
  const walk = async (path) => {
    const info = await lstat(path);
    if (info.isDirectory() && !info.isSymbolicLink()) {
      for (const entry of await readdir(path)) await walk(join(path, entry));
    }
    // 符号链接用 lutimes（utimes 会跟随链接，改到目标上）
    if (info.isSymbolicLink()) await lutimes(path, when, when);
    else await utimes(path, when, when);
  };
  await walk(root);
}

/** `tmp/<purpose>/<segment>/**` 夹具。 */
async function addTmp(home, purpose, segment, { ageDays = 45, bytes = 16 } = {}) {
  const dir = join(home, "tmp", purpose, segment);
  await put(join(dir, "payload.bin"), "x".repeat(bytes));
  await put(join(dir, "nested", "more.txt"), "y");
  await ageTree(dir, ageDays);
  return dir;
}

/** `backup/<purpose>/<stamp>/` 夹具。 */
async function addSnapshot(home, purpose, stamp, { ageDays = 10, bytes = 32 } = {}) {
  const dir = join(home, "backup", purpose, stamp);
  await put(join(dir, "manifest.json"), "{\"ok\":true}\n");
  await put(join(dir, "sessions", "s.jsonl"), "z".repeat(bytes));
  await ageTree(dir, ageDays);
  return dir;
}

/** `<purpose>/latest`（相对符号链接），指向同 purpose 下的某一份。 */
async function pointLatest(home, purpose, stamp) {
  const link = join(home, "backup", purpose, "latest");
  await rm(link, { force: true });
  await symlink(stamp, link);
}

const stamps = (count) => Array.from({ length: count }, (_, index) => `202612${pad(index + 1)}-100000`);

/** 盘面指纹：每个路径（含目录）的 mtime/size——report 前后必须一模一样。 */
async function inventory(root) {
  const rows = [];
  const walk = async (path) => {
    const info = await lstat(path);
    rows.push(`${path}\t${info.mtimeMs}\t${info.isDirectory() ? "dir" : info.size}`);
    if (info.isDirectory() && !info.isSymbolicLink()) {
      for (const entry of await readdir(path)) await walk(join(path, entry));
    }
  };
  await walk(root);
  return rows.sort();
}

const scopeOf = (result, scope) => result.scopes.find((entry) => entry.scope === scope);

// ── R1 / R7 / R8b：report 的判据与只读（含无阈值的汇总行） ─────────────────────────────────────────

test("R1 report：tmp 有日期段且超龄 → 列入可删，并报出体积", async () => {
  const home = await freshHome("r1", { withTmp: true });
  await addTmp(home, "ocr", "20260101", { ageDays: 45, bytes: 64 });
  const result = await runReclaim({ home, request: { report: true, olderThanDays: 30, keep: 5 }, deps: { now: NOW } });
  assert.equal(result.status, "reported");
  const tmp = scopeOf(result, "tmp");
  assert.deepEqual(tmp.deletable.map((entry) => entry.display), ["tmp/ocr/20260101"]);
  assert.ok(tmp.deletableBytes > 0, "可删量要有体积");
  assert.match(result.message, /tmp\/ocr\/20260101/);
  assert.match(result.message, /只读采集/, "report 的标题要写明只读");
});

test("R7 report 只读：盘面（含 mtime）一个字节都不变，并输出不符合约定的目录清单", async () => {
  const home = await freshHome("r7", { withTmp: true, withBackup: true });
  await addTmp(home, "ocr", "20260101", { ageDays: 45 });
  await put(join(home, "tmp", "ocr", "notes.txt"), "not a date segment\n");
  await addSnapshot(home, "daily", "20261201-100000", { ageDays: 20 });
  await put(join(home, "backup", "daily", "latest.new"), "");
  // rehearsal 在家目录的兄弟位置：指纹必须覆盖它，否则 R7 只证明了"home 没变"。
  const rehearsal = join(dirname(home), "lifeos-rehearsal-20260101");
  await put(join(rehearsal, "AGENTS.md"), "old\n");
  await ageTree(rehearsal, 90);
  const scopeRoot = dirname(home);
  const before = await inventory(scopeRoot);
  assert.ok(before.some((row) => row.includes("lifeos-rehearsal-20260101")), "指纹必须先证明自己看得见兄弟位置的 rehearsal");
  const result = await runReclaim({ home, request: { report: true, olderThanDays: 30, keep: 5 }, deps: { now: NOW } });
  assert.equal(result.status, "reported");
  assert.equal(scopeOf(result, "rehearsal").candidateCount, 1, "兄弟位置的 rehearsal 确实被扫到");
  assert.deepEqual(await inventory(scopeRoot), before, "report 不建目录、不动 mtime、不删");
  assert.ok(scopeOf(result, "tmp").nonconforming.some((item) => item.display.endsWith("tmp/ocr/notes.txt")), "R7 要输出不符合约定的清单");
  assert.match(result.message, /不符合命名约定/);
  assert.match(result.message, /tmp\/ocr\/notes\.txt/);
});

test("R8b report 不带阈值：可删量明说未计算，末行不打「0 项 / 0 B」（D2）", async () => {
  const home = await freshHome("r7b", { withTmp: true });
  await addTmp(home, "ocr", "20260101", { ageDays: 45 });
  const result = await runReclaim({ home, request: { report: true }, deps: { now: NOW } });
  const tmp = scopeOf(result, "tmp");
  assert.equal(tmp.computed, false, "没给 olderThanDays → 可删量未计算");
  assert.equal(tmp.deletable.length, 0);
  assert.equal(tmp.candidateCount, 1, "候选仍然报出来");
  assert.match(result.message, /可删量未计算/);
  assert.match(result.message, /没有默认值/);
  // D2（P2 复核）：末行不能是「合计可删：0 项 / 0 B」——那与上一行自相矛盾。
  assert.match(result.message, /合计可删：未计算（缺阈值，没有默认值：tmp）/);
  assert.doesNotMatch(result.message, /合计可删：0 项/);
});

test("R8d 混合态末行：已算的部分写出来，缺阈值的单独点名（P2 复核③）", async () => {
  const home = await freshHome("r8d", { withTmp: true, withBackup: true });
  await addTmp(home, "ocr", "20260101", { ageDays: 60 });
  await addSnapshot(home, "daily", "20261201-100000", { ageDays: 20 });
  // 给了 olderThanDays、没给 keep：tmp 算了（1 项），backups 缺阈值。
  const result = await runReclaim({ home, request: { report: true, olderThanDays: 30 }, deps: { now: NOW } });
  assert.match(result.message, /合计可删：未算全（已算 tmp 1 项 \/ [^；]+；缺阈值：backups）/);
  assert.doesNotMatch(result.message, /合计可删：0 项/);
});

// ── R2（A-R1 的锚点）：无日期段不自动删 ─────────────────────────────────

test("R2 tmp 无日期段：只在报告里列，apply 也不删", async () => {
  const home = await freshHome("r2", { withTmp: true });
  const stray = await put(join(home, "tmp", "ocr", "notes.txt"), "keep me\n");
  const archive = await put(join(home, "tmp", "home-clean-archive", "2026-12-17T10-00-00", "x.txt"), "archive\n");
  await ageTree(join(home, "tmp", "home-clean-archive"), 90);

  const report = await runReclaim({ home, request: { report: true, olderThanDays: 1, keep: 5 }, deps: { now: NOW } });
  const tmp = scopeOf(report, "tmp");
  assert.equal(tmp.deletable.length, 0, "无日期段不进删除清单");
  assert.deepEqual(tmp.nonconforming.map((item) => item.display).sort(), [
    "tmp/home-clean-archive/2026-12-17T10-00-00",
    "tmp/ocr/notes.txt",
  ]);
  assert.match(report.message, /不符合命名约定/);

  const applied = await runReclaim({ home, request: { scope: "tmp", apply: true, olderThanDays: 1 }, deps: { now: NOW } });
  assert.equal(applied.status, "deleted");
  assert.equal(applied.deleted.length, 0);
  assert.ok(existsSync(stray), "tmp/ocr/notes.txt 必须还在");
  assert.ok(existsSync(archive), "无日期段的目录必须还在（A-R1 变异后这条会红）");
});

// ── N12（C3 · f-qaw5zxw33ft5）：tests 布局 `tmp/tests/<YYYYMMDD>/run-*` 端到端 ─────────────────

test("N12 tests 布局：年龄按树里最迟 mtime（不看目录名）；olderThanDays=1 下新近不删、超龄删整日期目录", async () => {
  const home = await freshHome("tests-layout", { withTmp: true });
  // 夹具故意把目录名与 mtime 反过来，证明判据只看树里最迟 mtime、不看目录名：
  // ① 目录名旧（20260101）但整棵树只有 0.5 天前 → ageDays 0.5 ≤ 1 → 不删
  const oldNameRecent = join(home, "tmp", "tests", "20260101");
  await put(join(oldNameRecent, "run-a", "nested", "payload.txt"), "recent\n");
  await ageTree(oldNameRecent, 0.5);
  // ② 目录名新（20261222）但整棵树回拨 2 天前 → ageDays 2 > 1 → 删（删除单位 = 整个日期目录）
  const newNameOld = join(home, "tmp", "tests", "20261222");
  await put(join(newNameOld, "run-a", "payload.txt"), "old-a\n");
  await put(join(newNameOld, "run-b", "nested", "more.txt"), "old-b\n");
  await ageTree(newNameOld, 2);
  // ③ tests 下的平文件 / 非日期目录 → nonconforming，只报不删（既有行为）
  const flat = await put(join(home, "tmp", "tests", "notes.txt"), "flat\n");
  const stray = await put(join(home, "tmp", "tests", "not-a-date", "run-x", "x.txt"), "stray\n");
  await ageTree(join(home, "tmp", "tests", "not-a-date"), 90);

  const report = await runReclaim({ home, request: { report: true, olderThanDays: 1, keep: 5 }, deps: { now: NOW } });
  const tmp = scopeOf(report, "tmp");
  assert.equal(tmp.computed, true);
  assert.deepEqual(tmp.deletable.map((entry) => entry.display), ["tmp/tests/20261222"], "只列超龄的日期目录");
  assert.ok(tmp.skipped.some((item) => item.display === "tmp/tests/20260101" && /未超龄/.test(item.reason)),
    "目录名旧但 mtime 新近 → 未超龄（年龄不看目录名）");
  assert.deepEqual(tmp.nonconforming.map((item) => item.display).sort(), [
    "tmp/tests/not-a-date",
    "tmp/tests/notes.txt",
  ], "tests 下的平文件与非日期目录走 nonconforming，不进删除清单");

  const applied = await runReclaim({ home, request: { scope: "tmp", apply: true, olderThanDays: 1 }, deps: { now: NOW } });
  assert.equal(applied.status, "deleted");
  assert.deepEqual(applied.deleted.map((entry) => entry.display), ["tmp/tests/20261222"], "删除单位 = 整个日期目录");
  assert.equal(existsSync(newNameOld), false, "整个日期目录被删（run-a / run-b 与嵌套文件一起）");
  assert.ok(existsSync(join(oldNameRecent, "run-a", "nested", "payload.txt")), "新近日期目录里的内容原样保留");
  assert.ok(existsSync(flat), "不符合约定的平文件不删");
  assert.ok(existsSync(stray), "非日期目录不删");
});

// ── R3 / R3b / R5b：backups 保留 K 份（每 purpose）与 dry-run 同一判据 ───────────────────────────────────────────────

test("R3 backup 7 份 + keep:5 → 删最旧 2 份、保留 5", async () => {
  const home = await freshHome("r3", { withBackup: true });
  const all = stamps(7);
  for (const [index, stamp] of all.entries()) await addSnapshot(home, "daily", stamp, { ageDays: 30 - index });
  await pointLatest(home, "daily", all[6]);

  const result = await runReclaim({ home, request: { scope: "backups", apply: true, keep: 5 }, deps: { now: NOW } });
  assert.equal(result.status, "deleted");
  assert.deepEqual(result.deleted.map((entry) => entry.name).sort(), [all[0], all[1]]);
  for (const stamp of all.slice(2)) assert.ok(existsSync(join(home, "backup", "daily", stamp)), `保留 ${stamp}`);
  assert.ok(!existsSync(join(home, "backup", "daily", all[0])));
  assert.ok(existsSync(join(home, "backup", "daily", "latest")), "latest 链接本身不删");
});

test("R3b 每个 purpose 各自保留 K 份（不是全局 K）：两个 purpose 各留最新 1 份", async () => {
  // 这条锁 architect 2026-12-22 拍板的口径（feature 02 §4、本 Task 02-design §9.2）。
  // 夹具必须让"全局 K"与"per-purpose K"给出不同结果：pre-migration 的 latest 人为指向它的旧一份，
  // 于是 per-purpose K=1 → 保留新的一份、旧的一份被 latest 保护；全局 K=1 的预算被 daily 吃掉，
  // → pre-migration 一份都不保，新的一份会被删（这才是两者结果不同的形态）。
  const home = await freshHome("r3c", { withBackup: true });
  await addSnapshot(home, "daily", "20261201-100000", { ageDays: 5 });
  await addSnapshot(home, "daily", "20261202-100000", { ageDays: 4 });
  await pointLatest(home, "daily", "20261202-100000");
  await addSnapshot(home, "pre-migration", "20251201-100000", { ageDays: 400 });
  await addSnapshot(home, "pre-migration", "20251202-100000", { ageDays: 399 });
  await pointLatest(home, "pre-migration", "20251201-100000");

  const applied = await runReclaim({ home, request: { scope: "backups", apply: true, keep: 1 }, deps: { now: NOW } });
  assert.deepEqual(applied.deleted.map((entry) => entry.name), ["20261201-100000"], "只删 daily 里超出的那一份");
  assert.ok(existsSync(join(home, "backup", "pre-migration", "20251202-100000")),
    "每个 purpose 各留最近 1 份：全局 K 会把这份删掉（它的 latest 又指向旧的 A）");
  assert.ok(existsSync(join(home, "backup", "pre-migration", "20251201-100000")), "latest 目标（旧的一份）也保留");
  assert.ok(existsSync(join(home, "backup", "daily", "20261202-100000")));
});

test("R5b dry-run 与 apply 同一套判据：dry-run 列的就是 apply 删的", async () => {
  const home = await freshHome("r3b", { withBackup: true });
  const all = stamps(6);
  for (const stamp of all) await addSnapshot(home, "daily", stamp);
  await pointLatest(home, "daily", all[5]);
  const dry = await runReclaim({ home, request: { scope: "backups", keep: 4 }, deps: { now: NOW } });
  assert.equal(dry.status, "planned");
  const applied = await runReclaim({ home, request: { scope: "backups", apply: true, keep: 4 }, deps: { now: NOW } });
  assert.deepEqual(applied.deleted.map((entry) => entry.display), dry.deletable.map((entry) => entry.display));
});

// ── S11（A-R2 的锚点）：latest 目标拒绝删 ────────────────────────────────

test("R5 dry-run 不改盘：盘面指纹一个字节都不变（X1 硬要求；含兄弟位置的 rehearsal）", async () => {
  const home = await freshHome("r5-dry", { withTmp: true, withBackup: true });
  await addTmp(home, "ocr", "20260101", { ageDays: 60 });
  await addSnapshot(home, "daily", "20261201-100000", { ageDays: 20 });
  await addSnapshot(home, "daily", "20261202-100000", { ageDays: 19 });
  await pointLatest(home, "daily", "20261202-100000");
  // rehearsal 候选不在 home 里（在家目录的兄弟位置）：指纹必须覆盖它，否则 R5 只守住了半个盘面。
  const rehearsal = join(dirname(home), "lifeos-rehearsal-20260101");
  await put(join(rehearsal, "AGENTS.md"), "old\n");
  await ageTree(rehearsal, 90);
  const scopeRoot = dirname(home);
  const before = await inventory(scopeRoot);
  assert.ok(before.some((row) => row.includes("lifeos-rehearsal-20260101")), "指纹必须先证明自己看得见兄弟位置的 rehearsal（否则 R5 是假断言）");

  const dry = await runReclaim({ home, request: { scope: "tmp", olderThanDays: 30 }, deps: { now: NOW } });
  assert.equal(dry.status, "planned");
  assert.equal(dry.deletable.length, 1, "dry-run 必须列出会删什么");
  assert.deepEqual(await inventory(scopeRoot), before, "dry-run 不建目录、不动 mtime、不删");

  // 不带阈值的全 scope dry-run（含 rehearsal）：同样一个字节都不改。
  const bare = await runReclaim({ home, request: { apply: false }, deps: { now: NOW } });
  assert.equal(bare.status, "planned");
  assert.equal(scopeOf(bare, "rehearsal").candidateCount, 1, "兄弟位置的 rehearsal 确实被扫到");
  assert.deepEqual(await inventory(scopeRoot), before, "不带阈值的 dry-run 同样不改盘");
});

test("S11 latest 目标拒绝删（先换指）", async () => {
  const home = await freshHome("r4", { withBackup: true });
  const all = stamps(7);
  for (const [index, stamp] of all.entries()) await addSnapshot(home, "daily", stamp, { ageDays: 30 - index });
  await pointLatest(home, "daily", all[0]); // 人为把 latest 指向最旧的一份

  const dry = await runReclaim({ home, request: { scope: "backups", keep: 6 }, deps: { now: NOW } });
  const dryBackups = scopeOf(dry, "backups");
  assert.equal(dryBackups.deletable.length, 0, "唯一可删的正好是 latest 目标 → 一个都不删");
  assert.equal(dryBackups.skipped.length, 1);
  assert.match(dryBackups.skipped[0].reason, /latest 指向它/);

  const applied = await runReclaim({ home, request: { scope: "backups", apply: true, keep: 6 }, deps: { now: NOW } });
  assert.equal(applied.deleted.length, 0);
  assert.ok(existsSync(join(home, "backup", "daily", all[0])), "A-R2 变异后这条会红");
});

// ── R4：rehearsal 超龄 ──────────────────────────────────────────────────

test("R4 rehearsal：超龄的删、没超龄的留；前缀之外的不碰", async () => {
  const home = await freshHome("r5");
  const oldDir = join(dirname(home), "lifeos-rehearsal-20260101");
  const youngDir = join(dirname(home), "lifeos-rehearsal-20261220");
  const otherDir = join(dirname(home), "lifeos-other-20260101");
  await put(join(oldDir, "AGENTS.md"), "old\n");
  await put(join(youngDir, "AGENTS.md"), "young\n");
  await put(join(otherDir, "AGENTS.md"), "other\n");
  await ageTree(oldDir, 60);
  await ageTree(youngDir, 2);
  await ageTree(otherDir, 60);

  const report = await runReclaim({ home, request: { report: true, olderThanDays: 30, keep: 5 }, deps: { now: NOW } });
  const rehearsal = scopeOf(report, "rehearsal");
  assert.deepEqual(rehearsal.deletable.map((entry) => entry.name), ["lifeos-rehearsal-20260101"]);

  const applied = await runReclaim({ home, request: { scope: "rehearsal", apply: true, olderThanDays: 30 }, deps: { now: NOW } });
  assert.equal(applied.deleted.length, 1);
  assert.ok(!existsSync(oldDir));
  assert.ok(existsSync(youngDir), "没超龄的留");
  assert.ok(existsSync(otherDir), "前缀之外的不碰");
});

test("R4b rehearsal 的符号链接（指向家目录内部）不跟随、不删", async () => {
  const home = await freshHome("r5b");
  const stateDir = join(home, "state");
  await put(join(stateDir, "guest.db"), "db");
  const link = join(dirname(home), "lifeos-rehearsal-evil");
  await symlink(stateDir, link);

  const applied = await runReclaim({ home, request: { scope: "rehearsal", apply: true, olderThanDays: 0 }, deps: { now: NOW } });
  assert.equal(applied.deleted.length, 0);
  assert.ok(existsSync(join(stateDir, "guest.db")), "永久排除目录里的东西必须还在");
  assert.ok(existsSync(link), "连链接本身也不删（判据只认真实目录）");
});

// ── R6：永久排除 ────────────────────────────────────────────────────────

test("R6 任何 scope 都不碰永久排除目录（agents/projects/state/attachments/media/interaction-harness/config）", async () => {
  const home = await freshHome("r6", { withTmp: true, withBackup: true });
  const never = ["agents", "projects", "state", "attachments", "media", "interaction-harness", "config"];
  for (const name of never) await put(join(home, name, "keep.txt"), "keep\n");
  await addTmp(home, "ocr", "20260101", { ageDays: 90 });
  await addSnapshot(home, "daily", "20261201-100000", { ageDays: 90 });
  await addSnapshot(home, "daily", "20261202-100000", { ageDays: 89 });
  await pointLatest(home, "daily", "20261202-100000");
  const rehearsal = join(dirname(home), "lifeos-rehearsal-old");
  await put(join(rehearsal, "x.txt"), "x");
  await ageTree(rehearsal, 90);

  for (const request of [
    { scope: "tmp", apply: true, olderThanDays: 1 },
    { scope: "backups", apply: true, keep: 1 },
    { scope: "rehearsal", apply: true, olderThanDays: 1 },
  ]) {
    const result = await runReclaim({ home, request, deps: { now: NOW } });
    assert.ok(result.status === "deleted", `${request.scope} 应执行`);
  }
  for (const name of never) {
    assert.ok(existsSync(join(home, name, "keep.txt")), `${name}/ 必须原样保留`);
  }
});

test("R6b 树内符号链接只删链接本身：日期段目录里指向 state/ 的链接不会带走源", async () => {
  const home = await freshHome("r6b", { withTmp: true });
  await put(join(home, "state", "guest.db"), "db\n");
  const dir = await addTmp(home, "ocr", "20260101", { ageDays: 90 });
  await symlink(join(home, "state"), join(dir, "state-link"));
  await symlink(join(home, "state", "guest.db"), join(dir, "db-link"));
  await ageTree(dir, 90); // 建链接会刷新 mtime：年龄锚点看"最迟写入"，链接自己也要老
  const result = await runReclaim({ home, request: { scope: "tmp", apply: true, olderThanDays: 30 }, deps: { now: NOW } });
  assert.equal(result.deleted.length, 1);
  assert.ok(!existsSync(dir), "日期段目录整棵删");
  assert.ok(existsSync(join(home, "state", "guest.db")), "链接指向的 state/ 必须原样在（不跟随）");
});

// ── R8 / R8c：无默认值（apply）与参数分支 ────────────────────────────────────────

test("R8 keep / olderThanDays 缺失：apply 直接拒，且不静默用默认值", async () => {
  const home = await freshHome("r8", { withTmp: true, withBackup: true });
  await addTmp(home, "ocr", "20260101", { ageDays: 90 });
  await addSnapshot(home, "daily", "20261201-100000", { ageDays: 90 });

  const noKeep = await runReclaim({ home, request: { scope: "backups", apply: true }, deps: { now: NOW } });
  assert.equal(noKeep.status, "rejected");
  assert.match(noKeep.message, /缺 keep/);
  assert.match(noKeep.message, /没有默认值/);

  const noAge = await runReclaim({ home, request: { scope: "tmp", apply: true }, deps: { now: NOW } });
  assert.equal(noAge.status, "rejected");
  assert.match(noAge.message, /缺 olderThanDays/);

  assert.ok(existsSync(join(home, "tmp", "ocr", "20260101")), "被拒 = 一个字节都不删");
  assert.ok(existsSync(join(home, "backup", "daily", "20261201-100000")));
});

test("R8c 参数校验的其余分支：report+apply 互斥、apply 必须给 scope、负数/非整数被拒", async () => {
  for (const [request, pattern] of [
    [{ report: true, apply: true }, /互斥/],
    [{ apply: true, keep: 5 }, /必须指定 scope/],
    [{ scope: "tmp", apply: true, olderThanDays: -1 }, /不能是负数/],
    [{ scope: "backups", apply: true, keep: 1.5 }, /必须是整数/],
  ]) {
    const verdict = validateReclaimRequest(request);
    assert.equal(verdict.ok, false, JSON.stringify(request));
  }
  const verdict = validateReclaimRequest({ scope: "backups", apply: true, keep: 1.5 });
  assert.match(verdict.reasons.join(" "), /必须是整数/);
});

// ── R9：references 不在枚举里（类型 + 运行时） ───────────────────────────

test("R9 契约：scope 枚举恰好 tmp/rehearsal/backups，references 运行时被拒", async () => {
  assert.deepEqual([...RECLAIM_SCOPES], ["tmp", "rehearsal", "backups"]);
  assert.equal(SCOPE_ENUM_CONTRACT, true, "类型级断言（往枚举里加 references → typecheck 红）");
  const verdict = validateReclaimRequest({ scope: "references", apply: true, olderThanDays: 1 });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reasons.join(" "), /references 不在回收范围内/);
  const result = await runReclaim({ home: join(base, "r9", "home"), request: { scope: "references", report: true }, deps: { now: NOW } });
  assert.equal(result.status, "rejected");
});

// ── N1：中文路径 ───────────────────────────────────────────────────────

test("N1 中文路径：tmp/工作/20260101 正常列入并删除", async () => {
  const home = await freshHome("r10", { withTmp: true });
  const dir = await addTmp(home, "临时工作", "20260101", { ageDays: 40 });
  const report = await runReclaim({ home, request: { report: true, olderThanDays: 30, keep: 5 }, deps: { now: NOW } });
  assert.deepEqual(scopeOf(report, "tmp").deletable.map((entry) => entry.display), ["tmp/临时工作/20260101"]);
  const applied = await runReclaim({ home, request: { scope: "tmp", apply: true, olderThanDays: 30 }, deps: { now: NOW } });
  assert.equal(applied.deleted.length, 1);
  assert.ok(!existsSync(dir));
});

// ── R7b / R7c：snapshot 残留 / 命名约定 ────────────────────────────────────────────

test("R7b report 列 snapshot 残留（.tmp-* / latest.new / 悬空 latest / .lock），且 apply 不删它们", async () => {
  const home = await freshHome("left", { withBackup: true });
  await addSnapshot(home, "daily", "20261201-100000", { ageDays: 20 });
  await pointLatest(home, "daily", "20261201-100000");
  await mkdir(join(home, "backup", "daily", ".tmp-20261222-101500-123-ab12cd34"), { recursive: true });
  await put(join(home, "backup", "daily", "latest.new"), "");
  await put(join(home, "backup", "daily", ".lock"), "{\"pid\":123}\n");

  const report = await runReclaim({ home, request: { report: true, olderThanDays: 30, keep: 5 }, deps: { now: NOW } });
  const leftovers = scopeOf(report, "backups").leftovers;
  const kinds = leftovers.map((item) => item.kind).sort();
  assert.deepEqual(kinds, ["latest.new", "lock", "tmp-dir"]);
  assert.match(report.message, /snapshot 残留/);

  const applied = await runReclaim({ home, request: { scope: "backups", apply: true, keep: 0 }, deps: { now: NOW } });
  assert.equal(applied.deleted.length, 0, "keep:0 时只剩 latest 目标，它也是禁删的");
  assert.ok(existsSync(join(home, "backup", "daily", ".tmp-20261222-101500-123-ab12cd34")));
  assert.ok(existsSync(join(home, "backup", "daily", "latest.new")));
  assert.ok(existsSync(join(home, "backup", "daily", ".lock")));
});

test("R7c 悬空 latest 只报不删；不符合命名约定的快照目录永远不进删除清单", async () => {
  const home = await freshHome("naming", { withBackup: true });
  await addSnapshot(home, "daily", "20261201-100000", { ageDays: 20 });
  await put(join(home, "backup", "daily", "manual-20261220", "x.txt"), "manual\n");
  await pointLatest(home, "daily", "20261202-100000"); // 目标不存在 → 悬空

  const report = await runReclaim({ home, request: { report: true, olderThanDays: 30, keep: 5 }, deps: { now: NOW } });
  const backups = scopeOf(report, "backups");
  assert.deepEqual(backups.nonconforming.map((item) => item.display), ["backup/daily/manual-20261220"]);
  assert.ok(backups.leftovers.some((item) => item.kind === "dangling-latest" && item.display.endsWith("/latest")));
  assert.equal(backups.deletable.length, 0, "keep:5 ≥ 1 份 → 不能删");

  // latest 悬空 = 没有受保护的目标；keep:0 允许删掉那道快照，但不符合命名约定的目录永远不删。
  const applied = await runReclaim({ home, request: { scope: "backups", apply: true, keep: 0 }, deps: { now: NOW } });
  assert.equal(applied.deleted.length, 1);
  assert.ok(!existsSync(join(home, "backup", "daily", "20261201-100000")));
  assert.ok(existsSync(join(home, "backup", "daily", "manual-20261220")), "不符合命名约定的目录不会自动删");
});

test("S11b latest 旧形态（不是符号链接）→ 本 purpose 全部保留", async () => {
  const home = await freshHome("oldform", { withBackup: true });
  const all = stamps(3);
  for (const stamp of all) await addSnapshot(home, "daily", stamp);
  await put(join(home, "backup", "daily", "latest"), "not-a-symlink\n");

  const report = await runReclaim({ home, request: { report: true, olderThanDays: 30, keep: 1 }, deps: { now: NOW } });
  const backups = scopeOf(report, "backups");
  assert.equal(backups.deletable.length, 0);
  assert.ok(backups.nonconforming.some((item) => item.reason.includes("不是符号链接")));
  assert.ok(backups.skipped.every((item) => item.reason.includes("latest")));
});

// ── N2–N6、N11：通用行为（幂等 / 竞态 / 同一判据 / 审计 / 解析器） ────────────────────────────────────────────────────────────

test("N2 apply 幂等：第二次跑没有可删项，状态仍 ok", async () => {
  const home = await freshHome("idem", { withTmp: true });
  await addTmp(home, "ocr", "20260101", { ageDays: 60 });
  const first = await runReclaim({ home, request: { scope: "tmp", apply: true, olderThanDays: 30 }, deps: { now: NOW } });
  assert.equal(first.deleted.length, 1);
  const second = await runReclaim({ home, request: { scope: "tmp", apply: true, olderThanDays: 30 }, deps: { now: NOW } });
  assert.equal(second.status, "deleted");
  assert.equal(second.deleted.length, 0);
});

test("N3 删前竞态：候选在 plan 之后变成符号链接 → 拒删并报失败原因", async () => {
  const home = await freshHome("race", { withTmp: true });
  const dir = await addTmp(home, "ocr", "20260101", { ageDays: 60 });
  const outside = await freshHome("race-outside");
  const result = await runReclaim({
    home, request: { scope: "tmp", apply: true, olderThanDays: 30 }, deps: {
      now: NOW,
      beforeDelete: async (entry) => {
        if (entry.path !== dir) return;
        await rm(dir, { recursive: true, force: true });
        await symlink(outside, dir);
      },
    },
  });
  assert.equal(result.status, "failed");
  assert.equal(result.failed.length, 1);
  assert.match(result.failed[0].reason, /符号链接/);
  assert.ok(existsSync(outside), "链接指向的目录必须还在");
});

test("N11 latest 改指竞态：plan 之后指向要删的那份 → 删前复核拦住、跳过并报原因", async () => {
  const home = await freshHome("n11", { withBackup: true });
  const all = stamps(3);
  for (const stamp of all) await addSnapshot(home, "daily", stamp);
  await pointLatest(home, "daily", all[2]);

  const result = await runReclaim({
    home,
    request: { scope: "backups", apply: true, keep: 1 },
    deps: {
      now: NOW,
      beforeDelete: async (entry) => {
        if (entry.name !== all[0]) return;
        await pointLatest(home, "daily", all[0]); // 删除窗口里把 latest 改指到它
      },
    },
  });
  assert.deepEqual(result.skippedAtApply.map((item) => item.display), ["backup/daily/20261201-100000"]);
  assert.match(result.skippedAtApply[0].reason, /latest 指向它/);
  assert.ok(existsSync(join(home, "backup", "daily", all[0])), "刚被指向的那份不能删");
  assert.deepEqual(result.deleted.map((entry) => entry.name), [all[1]]);
  assert.equal(result.status, "deleted");
  assert.match(result.message, /跳过/);
});

test("N4 注入口径：planReclaim 与 runReclaim 同一份判定（report 的 deletable 就是 apply 的清单）", async () => {
  const home = await freshHome("parity", { withTmp: true, withBackup: true });
  await addTmp(home, "ocr", "20260101", { ageDays: 60 });
  await addSnapshot(home, "daily", "20261201-100000", { ageDays: 60 });
  await addSnapshot(home, "daily", "20261202-100000", { ageDays: 59 });
  await pointLatest(home, "daily", "20261202-100000");
  const input = { mode: "apply", scopes: ["tmp", "backups"], olderThanDays: 30, keep: 1 };
  const plan = await planReclaim({ home, input, now: NOW });
  const applied = await runReclaim({ home, request: { scope: undefined, apply: true }, deps: { now: NOW } });
  assert.equal(applied.status, "rejected", "apply 不给 scope 一律拒");
  const appliedScoped = await runReclaim({
    home,
    request: { scope: "tmp", apply: true, olderThanDays: 30 },
    deps: { now: NOW },
  });
  const plannedTmp = plan.scopes.find((report) => report.scope === "tmp").deletable.map((entry) => entry.display);
  assert.deepEqual(appliedScoped.deleted.map((entry) => entry.display), plannedTmp);
});

test("N5 审计 detail：结构化事实（mode/scopes/阈值/状态/条数/字节），不含正文", async () => {
  const home = await freshHome("audit-detail", { withTmp: true });
  await addTmp(home, "ocr", "20260101", { ageDays: 60 });
  const result = await runReclaim({ home, request: { scope: "tmp", apply: true, olderThanDays: 30 }, deps: { now: NOW } });
  const detail = JSON.parse(reclaimAuditDetail(result, { mode: "apply", scopes: ["tmp"], olderThanDays: 30 }));
  assert.equal(detail.mode, "apply");
  assert.deepEqual(detail.scopes, ["tmp"]);
  assert.equal(detail.olderThanDays, 30);
  assert.equal(detail.status, "deleted");
  assert.equal(detail.deleted, 1);
  assert.ok(detail.deletedBytes > 0);
  assert.equal(detail.keep, undefined);
});

test("N6 解析器：日期段/时间戳只认合法日历（20260230、20261301 都不算）", () => {
  assert.ok(parseDateSegment("20260101") instanceof Date);
  assert.equal(parseDateSegment("20260230"), undefined);
  assert.equal(parseDateSegment("20261301"), undefined);
  assert.equal(parseDateSegment("2026011"), undefined);
  assert.equal(parseDateSegment("home-clean-archive"), undefined);
  assert.ok(parseSnapshotSegment("20261201-100000") instanceof Date);
  assert.ok(parseSnapshotSegment("20261201-1000") instanceof Date, "方案文档写 HHMM，也认");
  assert.equal(parseSnapshotSegment("20261201-250000"), undefined);
  assert.equal(parseSnapshotSegment("manual-20261220"), undefined);
});

// ── N7–N10：工具层（真实入口）/ 审计落库 / 夹具自检 ──────────────────────────────────────────────────

test("N7 工具登记：策略表 admin 档 + 可授予 + 真的注册 + 描述写明只读优先/references 不可用", async () => {
  assert.equal(policyOf("lifeos_reclaim")?.access, "admin", "删产物不可逆 → admin 档");
  assert.ok(!effectiveToolsOf({ id: "reviewer" }).includes("lifeos_reclaim"), "普通 Agent 默认没有");
  assert.ok(effectiveToolsOf({ id: "lifeosagent" }).includes("lifeos_reclaim"), "管理员有");
  assert.ok(effectiveToolsOf({ id: "reviewer", tools: { granted: ["lifeos_reclaim"] } }).includes("lifeos_reclaim"), "授予后也有");
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tools = createAgentTools({ agentId: "lifeosagent", projectId: "workspace" });
  const tool = tools.find((candidate) => candidate.name === "lifeos_reclaim");
  assert.ok(tool !== undefined, "工具必须真的注册（不是只在策略表里）");
  assert.match(tool.description, /references/);
  assert.match(tool.description, /no defaults|No default|no default/);
  assert.match(tool.description, /dry-run/i);
  assert.deepEqual(tool.parameters.properties.scope.anyOf.map((item) => item.const), ["tmp", "rehearsal", "backups"],
    "参数 schema 里也没有 references（类型级那一半）");
});

test("N8 工具层：report 默认只读，details 透出计划；apply 缺 keep 被拒", async () => {
  const home = await freshHome("tool", { withTmp: true, withBackup: true });
  await addSnapshot(home, "daily", "20261201-100000", { ageDays: 30 });
  process.env.LIFEOS_HOME = home;
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tool = createAgentTools({ agentId: "lifeosagent", projectId: "workspace" }).find((candidate) => candidate.name === "lifeos_reclaim");
  assert.ok(tool !== undefined);

  const report = await tool.execute("call-report", { report: true });
  assert.equal(report.details.mode, "report");
  assert.equal(report.details.status, "reported");

  const refused = await tool.execute("call-apply", { scope: "backups", apply: true });
  assert.equal(refused.details.status, "rejected");
  assert.match(refused.content[0].text, /缺 keep/);
  assert.ok(existsSync(join(home, "backup", "daily", "20261201-100000")));
});

test("N9 审计：apply 记一条 reclaim（结构化 detail）；report 不记", async () => {
  const home = await freshHome("audit", { withTmp: true });
  await addTmp(home, "ocr", "20260101", { ageDays: 60 });
  process.env.LIFEOS_HOME = home;
  const { createAgentTools } = await import("../src/agent-tools.ts");
  const tool = createAgentTools({ agentId: "lifeosagent", projectId: "workspace" }).find((candidate) => candidate.name === "lifeos_reclaim");
  assert.ok(tool !== undefined);
  await tool.execute("call-report", { report: true });
  await tool.execute("call-apply", { scope: "tmp", apply: true, olderThanDays: 30 });

  const db = new DatabaseSync(join(home, "state", "guest.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT actor, detail FROM guest_audit WHERE action = 'reclaim'").all();
    assert.equal(rows.length, 1, "report 不记审计，apply 记一条");
    assert.equal(rows[0].actor, "lifeosagent");
    const detail = JSON.parse(rows[0].detail);
    assert.equal(detail.mode, "apply");
    assert.equal(detail.status, "deleted");
    assert.equal(detail.deleted, 1);
  } finally {
    db.close();
  }
});

test("N10 夹具自检：临时家目录之外的真实目录没被碰（rehearsal 落在 base 内）", async () => {
  const home = await freshHome("isolation");
  assert.ok((await realpath(home)).startsWith(await realpath(base)), "home 必须在临时 base 里");
  assert.equal(dirname(home).startsWith(base), true, "rehearsal 的兄弟目录也必须在临时 base 里");
  await chmod(home, 0o700);
  const info = await stat(home);
  assert.ok(info.isDirectory());
});
