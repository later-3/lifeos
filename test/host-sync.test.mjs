// host-sync（0016 §3.3 + §9 v6；Task 0070 P2）的判定：排除表、三方对齐、跳过运行中会话、SQLite 取新、快照读写。
//
// 为什么这些判定必须有单测：它是整件事里**唯一会覆盖别人改动**的地方。
// 判错一次的代价不是「多拷几个文件」，是把用户在某一边写的会话/文档**静默擦掉**——
// 而这种错在真实两端跑起来之后看不出来（两边都不报错，文件只是回到了旧内容）。
// 所以三方比较的每种组合（一边变 / 两边变 / 删 / 新增 / 同内容）各有一条用例，
// 排除表也要**在真实家根上**验一次（设计原话：不能在只小树里测）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir, tmpdir } from "node:os";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  ALLOW_ALL, DEFAULT_EXCLUSION, EXCLUDES, LITE_EXCLUDES, MINIMAL_ONLY, SNAPSHOT_NAME, createExclusionProfile,
  createInclusionProfile, isBusySessionFile, isExcluded, lockIsStale, missingPathsFromTarStderr, planOneWay, planSync, readSnapshot, scanHome,
  sha256OfBuffer, sqliteGroupOf, summarizeDeltas, writeSnapshot,
} from "../scripts/host-sync-core.mjs";

const entry = (h, size = 10, m = 1_000) => ({ h, s: size, m });
const paths = (list) => list.map((item) => (typeof item === "string" ? item : item.p));

// ————————————————————————————————————————————————————————————
// 排除表（设计 §2.4）
// ————————————————————————————————————————————————————————————

test("HS-X1 排除表：根锚定目录 / ** 前缀 / 无斜杠同名文件三类语义", () => {
  // 根锚定的目录：匹配自己与全部后代，但不匹配别处的同名子目录（projects/lifeos/reference 要同步）
  assert.equal(isExcluded("reference"), true);
  assert.equal(isExcluded("reference/repo-a/README.md"), true);
  assert.equal(isExcluded("projects/lifeos/reference/a.md"), false, "只有家根的 reference/ 是外部克隆缓存");
  assert.equal(isExcluded("logs/backend-2026-12-18.jsonl"), true);
  assert.equal(isExcluded("cache/x"), true);
  assert.equal(isExcluded("tmp/home-clean-archive/a"), true);
  assert.equal(isExcluded("tmp_auto/b"), true);
  assert.equal(isExcluded("venv-mlx/lib/x"), true);
  // 根锚定的精确文件
  assert.equal(isExcluded("state/dev-ports.json"), true);
  assert.equal(isExcluded("state/schedules/.runner.json"), true);
  assert.equal(isExcluded("state/host-sync-state.json"), true, "快照自身不参与同步");
  // **/ 前缀：任意深度
  assert.equal(isExcluded("agents/a/projects/p/features/f/tasks/0001-x/repo/src/main.ts"), true);
  assert.equal(isExcluded("agents/a/projects/p/features/f/tasks/0001-x/repo"), true, "工作区目录本身也要剪枝");
  assert.equal(isExcluded("agents/a/projects/p/features/f/tasks/0001-x/home/agents/a/x.md"), false, "Task 的 home 工作区要同步");
  assert.equal(isExcluded("agents/a/projects/p/features/f/tasks/0001-x/evidence/log.txt"), false);
  // 无斜杠：任意深度同名文件
  assert.equal(isExcluded(".DS_Store"), true);
  assert.equal(isExcluded("._.gitignore"), true, "macOS 的 AppleDouble 伴生文件也是垃圾");
  assert.equal(isExcluded("agents/a/projects/p/._agent.json"), true);
  assert.equal(isExcluded("agents/a/projects/p/.DS_Store"), true);
  assert.equal(isExcluded("projects/lifeos/specs/.DS_Store"), true);
  // 该同步的内容一条都不能被吃掉
  for (const keep of [
    "agents/coder/agent.json",
    "agents/coder/projects/lifeos/sessions/20261218_01a2.jsonl",
    "projects/lifeos/specs/code/backend/code.md",
    "interaction-harness/protocol.md",
    "config/models.json",
    "state/guest.db",
    "memory/user/default/data/memos.db",
    ".git/HEAD",
    "users/u-1/user.json",
    "long-agents.json",
  ]) {
    assert.equal(isExcluded(keep), false, keep + " 必须同步");
  }
  assert.ok(EXCLUDES.includes(SNAPSHOT_NAME), "快照文件必须在排除表里");
});

test("HS-X2 排除表在真实家根上生效（只扫元数据，不读内容）", async (t) => {
  const home = join(homedir(), ".lifeos");
  const has = await stat(home).then(() => true, () => false);
  if (!has) return t.skip("这台机器上没有 ~/.lifeos");
  const scan = await scanHome(home, { hash: false });
  const emitted = Object.keys(scan.files);
  assert.ok(emitted.length > 0, "真实家根不该给出空清单");
  // ① 扫出来的路径里一条都不能命中排除表（否则 apply 会去读 16G 的 reference/）
  for (const p of emitted) assert.equal(isExcluded(p), false, p + " 被扫出来了，但它命中排除表");
  assert.equal(scan.stats.excluded > 0, true, "真实家根上应当有被排除的条目（reference/logs 之类）");
  // ② 已知被排除的顶层目录一个都没进来
  for (const p of emitted) {
    assert.ok(!p.startsWith("reference/"), "reference/ 不该被扫");
    assert.ok(!p.startsWith("logs/"), "logs/ 不该被扫");
    assert.equal(/\/tasks\/[^/]+\/repo\//.test(p), false, "repo 工作区不该被扫");
  }
});

// ————————————————————————————————————————————————————————————
// 跳过运行中的会话文件
// ————————————————————————————————————————————————————————————

test("HS-S1 运行中会话文件按 sessionId 后缀精确命中，别的会话文件照常同步", () => {
  const busy = new Set(["01a28691-1038-71f5-8f3d-8a16de1ea085"]);
  const mine = "agents/coder/projects/lifeos/sessions/20261218_01a28691-1038-71f5-8f3d-8a16de1ea085.jsonl";
  const other = "agents/coder/projects/lifeos/sessions/20261217_01a27000-0000-70f5-8f3d-8a1600000000.jsonl";
  assert.equal(isBusySessionFile(mine, busy), true);
  assert.equal(isBusySessionFile(other, busy), false);
  assert.equal(isBusySessionFile("agents/coder/x_01a28691-1038-71f5-8f3d-8a16de1ea085.jsonl", busy), false, "不在 sessions/ 下不算会话文件");
  assert.equal(isBusySessionFile("agents/coder/projects/lifeos/sessions/t_001a28691-1038-71f5-8f3d-8a16de1ea085.jsonl", busy), false, "前缀相似不误伤");
});

// ————————————————————————————————————————————————————————————
// 排除表可配置：`.venv`、轻量预设、任意追加
// ————————————————————————————————————————————————————————————

test("HS-X3 `.venv` 被排除（2033 条 symlink + 115 MB 不再进同步集合），`venv` 不行", () => {
  assert.ok(EXCLUDES.includes("**/.venv/"), "基础排除表必须有 **/.venv/");
  assert.equal(isExcluded("agents/a/projects/p/tools/md2docx/.venv/bin/python"), true);
  assert.equal(isExcluded("agents/a/projects/p/tools/md2docx/.venv"), true, "目录本身也要剪枝");
  assert.equal(isExcluded("agents/a/projects/p/tools/md2docx/.venv/lib/site-packages/x.py"), true);
  assert.equal(isExcluded("agents/a/projects/p/tools/md2docx/venv/notes.md"), false, "名字相近不能误伤");
  assert.equal(isExcluded("agents/a/projects/p/tools/md2docx/.venvx/a"), false);
  assert.equal(isExcluded("agents/a/projects/p/tools/md2docx/README.md"), false);
});

test("HS-X4 轻量预设：只多排三块（task home / evidence / .git），其余一概不变", () => {
  const lite = createExclusionProfile({ lite: true });
  assert.deepEqual(LITE_EXCLUDES, ["**/tasks/*/home/", "**/tasks/*/evidence/", ".git/"]);
  for (const item of [
    "agents/a/projects/p/features/f/tasks/0001-x/home/agents/a/doc.md",
    "agents/a/projects/p/features/f/tasks/0001-x/evidence/log.txt",
    ".git/HEAD",
  ]) {
    assert.equal(DEFAULT_EXCLUSION.isExcluded(item), false, item + " 默认要同步");
    assert.equal(lite.isExcluded(item), true, item + " 轻量要排除");
  }
  assert.equal(lite.isExcluded("reference/x"), true, "基础表咬住的仍然要咬");
  assert.equal(lite.isExcluded("agents/a/projects/p/features/f/tasks/0001-x/repo/src/a.ts"), true);
  assert.equal(lite.isExcluded("agents/coder/projects/lifeos/sessions/20261218_a.jsonl"), false, "sessions 必须留（轻量的主体就是它）");
  assert.equal(lite.isExcluded("projects/lifeos/specs/code/backend/code.md"), false);
  assert.equal(lite.isExcluded("state/guest.db"), false);
  const withExtra = createExclusionProfile({ lite: true, extra: ["tmp-big/"] });
  assert.equal(withExtra.patterns.length, EXCLUDES.length + LITE_EXCLUDES.length + 1);
  assert.equal(withExtra.patterns.at(-1), "tmp-big/");
  assert.equal(withExtra.isExcluded("tmp-big/a.bin"), true);
  assert.deepEqual(withExtra.extra, ["tmp-big/"]);
});

test("HS-X5 自定义排除集同时作用于扫描、三方比较与防御检查（一处输入、三处一致）", async () => {
  const root = await mkdtemp(join(tmpdir(), "hs-lite-"));
  try {
    await mkdir(join(root, ".git"), { recursive: true });
    await writeFile(join(root, ".git", "HEAD"), "ref");
    await mkdir(join(root, "agents/a/projects/p/features/f/tasks/0001-x/home"), { recursive: true });
    await writeFile(join(root, "agents/a/projects/p/features/f/tasks/0001-x/home/doc.md"), "doc");
    await mkdir(join(root, "agents/a/projects/p/features/f/tasks/0001-x/evidence"), { recursive: true });
    await writeFile(join(root, "agents/a/projects/p/features/f/tasks/0001-x/evidence/log.txt"), "ev");
    await mkdir(join(root, "agents/coder/projects/lifeos/sessions"), { recursive: true });
    await writeFile(join(root, "agents/coder/projects/lifeos/sessions/20261218_a.jsonl"), "{}");

    const lite = createExclusionProfile({ lite: true });
    const full = await scanHome(root, { hash: false });
    const liteScan = await scanHome(root, { hash: false, exclusion: lite });
    assert.deepEqual(Object.keys(liteScan.files), ["agents/coder/projects/lifeos/sessions/20261218_a.jsonl"]);
    assert.equal(Object.keys(full.files).length, 4, "默认集合下四份都在（含 .git/HEAD）");

    const plan = planSync({
      a: { ".git/HEAD": { h: "a", s: 1, m: 1 }, "keep.md": { h: "k", s: 1, m: 1 } },
      b: {}, snapshot: {}, exclusion: lite,
    });
    assert.deepEqual(plan.push.map((item) => item.p), ["keep.md"], "索引里混进 .git/HEAD 也不能被推");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("HS-X6 `node_modules` 任意深度都排（与家目录仓 `.lifeos/.gitignore` 同一条判据），但不误伤相似名", () => {
  assert.ok(EXCLUDES.includes("**/node_modules/"), "基础排除表必须有 **/node_modules/");
  // 真实场景：这个目录叫 repo-baseline，`**/tasks/*/repo/` 咬不住，靠本条挡住（实测 843 MB + 864 symlink）
  assert.equal(isExcluded("agents/a/projects/p/features/f/tasks/0023-x/repo-baseline/frontend/node_modules"), true);
  assert.equal(isExcluded("agents/a/projects/p/features/f/tasks/0023-x/repo-baseline/frontend/node_modules/react/index.js"), true);
  assert.equal(isExcluded("workspaces/x/node_modules/pkg/a.js"), true);
  assert.equal(isExcluded("node_modules/a.js"), true);
  // 大小写 / 命名边界不误伤（判据是路径段完全相等，不是包含）
  assert.equal(isExcluded("agents/a/my-node_modules/a.js"), false);
  assert.equal(isExcluded("agents/a/node_modules_old/a.js"), false);
  assert.equal(isExcluded("projects/lifeos/knowledge/node_modules.md"), false);
  assert.equal(isExcluded("agents/a/node_modules.md"), false);
  // 轻量口径也包含它（预设是在基础表之上的追加，不是替换）
  assert.equal(createExclusionProfile({ lite: true }).isExcluded("x/node_modules/y.js"), true);
});

// ————————————————————————————————————————————————————————————
// 三方对齐（设计 §9 v6）：每种组合一条
// ————————————————————————————————————————————————————————————

test("HS-P1 只有一边改 → 拷到另一边；两边改成同一份 → 采纳不冲突", () => {
  const S = "same";
  let plan = planSync({ a: { p: entry("a2") }, b: { p: entry(S) }, snapshot: { p: entry(S) } });
  assert.deepEqual(paths(plan.push), ["p"]);
  assert.deepEqual(plan.pull, []);
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.nextFiles.p.h, "a2");
  plan = planSync({ a: { p: entry(S) }, b: { p: entry("b2") }, snapshot: { p: entry(S) } });
  assert.deepEqual(paths(plan.pull), ["p"]);
  assert.deepEqual(plan.push, []);
  assert.equal(plan.nextFiles.p.h, "b2");
  plan = planSync({ a: { p: entry("new") }, b: { p: entry("new") }, snapshot: { p: entry(S) } });
  assert.deepEqual(plan.push, []);
  assert.deepEqual(plan.pull, []);
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.nextFiles.p.h, "new");
});

test("HS-P2 两边都改且不同 → 冲突：不覆盖、保留旧快照（下次还会再报）", () => {
  const plan = planSync({ a: { p: entry("a2") }, b: { p: entry("b2") }, snapshot: { p: entry("old") } });
  assert.deepEqual(plan.push, []);
  assert.deepEqual(plan.pull, []);
  assert.deepEqual(plan.deleteOnA, []);
  assert.deepEqual(plan.deleteOnB, []);
  assert.equal(plan.conflicts.length, 1);
  assert.equal(plan.conflicts[0].p, "p");
  assert.match(plan.conflicts[0].reason, /两边都改/);
  assert.equal(plan.nextFiles.p.h, "old", "冲突时快照必须保持旧值，否则下次就当没冲突了");
});

test("HS-P3 新增：只一边有 → 推/拉；两边都有且同 → 采纳；两边都有且不同 → 冲突", () => {
  let plan = planSync({ a: { n: entry("h1") }, b: {}, snapshot: {} });
  assert.deepEqual(paths(plan.push), ["n"]);
  plan = planSync({ a: {}, b: { n: entry("h1") }, snapshot: {} });
  assert.deepEqual(paths(plan.pull), ["n"]);
  plan = planSync({ a: { n: entry("h1") }, b: { n: entry("h1") }, snapshot: {} });
  assert.deepEqual(plan.push, []);
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.nextFiles.n.h, "h1");
  plan = planSync({ a: { n: entry("h1") }, b: { n: entry("h2") }, snapshot: {} });
  assert.equal(plan.conflicts.length, 1, "没有快照时两边不同只能算冲突，不能猜谁是权威");
  assert.equal(plan.nextFiles.n, undefined, "冲突且无旧快照 → 不写快照");
});

test("HS-P4 删除同理：一边删且另一边没改 → 传播删除；另一边改过 → 冲突；两边都删 → 剪掉快照", () => {
  let plan = planSync({ a: { d: entry("same") }, b: {}, snapshot: { d: entry("same") } });
  assert.deepEqual(plan.deleteOnA, ["d"]);
  assert.deepEqual(plan.push, []);
  assert.equal(plan.nextFiles.d, undefined);
  plan = planSync({ a: {}, b: { d: entry("same") }, snapshot: { d: entry("same") } });
  assert.deepEqual(plan.deleteOnB, ["d"]);
  plan = planSync({ a: { d: entry("changed") }, b: {}, snapshot: { d: entry("same") } });
  assert.equal(plan.conflicts.length, 1);
  assert.deepEqual(plan.deleteOnB, []);
  assert.equal(plan.nextFiles.d.h, "same");
  plan = planSync({ a: {}, b: { d: entry("changed") }, snapshot: { d: entry("same") } });
  assert.equal(plan.conflicts.length, 1);
  assert.deepEqual(plan.deleteOnA, []);
  plan = planSync({ a: {}, b: {}, snapshot: { d: entry("same") } });
  assert.equal(plan.pruned, 1);
  assert.deepEqual(plan.prunedPaths, ["d"], "剪掉了哪一条要能拿出来：CLI 要靠它把快照里的旧条目删掉");
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.nextFiles.d, undefined);
});

test("HS-P5 运行中的会话文件：不推不拉不删、快照保持原值（下次再对齐）", () => {
  const sid = "01a28691-1038-71f5-8f3d-8a16de1ea085";
  const p = "agents/coder/projects/lifeos/sessions/20261218_" + sid + ".jsonl";
  const plan = planSync({
    a: { [p]: entry("growing") }, b: { [p]: entry("old") }, snapshot: { [p]: entry("old") }, busySessionIds: [sid],
  });
  assert.deepEqual(plan.push, []);
  assert.deepEqual(plan.pull, []);
  assert.equal(plan.skipped.length, 1);
  assert.equal(plan.skipped[0].p, p);
  assert.equal(plan.nextFiles[p].h, "old", "跳过的文件快照必须保持原值：这一轮没对齐它");
  const fresh = planSync({ a: { [p]: entry("growing") }, b: {}, snapshot: {}, busySessionIds: [sid] });
  assert.equal(fresh.nextFiles[p], undefined, "跳过的文件不进快照");
  const free = planSync({ a: { [p]: entry("growing") }, b: { [p]: entry("old") }, snapshot: { [p]: entry("old") }, busySessionIds: [] });
  assert.deepEqual(paths(free.push), [p], "不在跑就正常参与对齐");
});

test("HS-P6 SQLite：内容不同以 mtime 新的一侧为准（两个方向），同一时刻不同内容 → 冲突", () => {
  const p = "state/guest.db";
  let plan = planSync({ a: { [p]: entry("ha", 100, 2000) }, b: { [p]: entry("hb", 100, 1000) }, snapshot: { [p]: entry("hb", 100, 1000) } });
  assert.deepEqual(paths(plan.push), [p]);
  assert.deepEqual(plan.conflicts, [], "二进制库不能报冲突，设计规定取新的一侧");
  plan = planSync({ a: { [p]: entry("ha", 100, 1000) }, b: { [p]: entry("hb", 100, 3000) }, snapshot: { [p]: entry("ha", 100, 1000) } });
  assert.deepEqual(paths(plan.pull), [p]);
  plan = planSync({ a: { [p]: entry("ha", 100, 5000) }, b: { [p]: entry("hb", 100, 5000) }, snapshot: {} });
  assert.equal(plan.conflicts.length, 1);
  // 整组走：库被决定推过去时，对端多出来的 -wal/-shm 必须删掉（不然新库配旧 WAL）
  plan = planSync({
    a: { [p]: entry("ha2", 100, 9000) },
    b: { [p]: entry("hb", 100, 1000), [p + "-wal"]: entry("w", 10, 1000), [p + "-shm"]: entry("s", 10, 1000) },
    snapshot: {},
  });
  assert.deepEqual(paths(plan.push), [p], "只推库本体（A 上没有 wal/shm）");
  assert.deepEqual(plan.deleteOnB, [p + "-wal", p + "-shm"], "对端的旧 WAL 必须删，否则库和 WAL 不是一对");
  assert.equal(sqliteGroupOf(p + "-wal"), p);
  assert.equal(sqliteGroupOf("agents/a/x.jsonl"), undefined);
});

test("HS-P7 排除表里的路径即使出现在索引里也不参与（防御：索引构造出错时不误改）", () => {
  const plan = planSync({ a: { "reference/x/a.md": entry("a") }, b: { "reference/x/a.md": entry("b") }, snapshot: {} });
  assert.deepEqual(plan.push, []);
  assert.deepEqual(plan.pull, []);
  assert.deepEqual(plan.conflicts, []);
  assert.equal(plan.nextFiles["reference/x/a.md"], undefined);
});

test("HS-P8 多个文件混合时各归各类（一条用例钉住不串）", () => {
  const plan = planSync({
    a: { "only-a.md": entry("x"), "both.md": entry("new-a"), "conflict.md": entry("a3"), "del-on-b.md": entry("same") },
    b: { "only-b.md": entry("y"), "both.md": entry("old"), "conflict.md": entry("b3") },
    snapshot: { "both.md": entry("old"), "conflict.md": entry("old"), "del-on-b.md": entry("same") },
  });
  assert.deepEqual(paths(plan.push).sort(), ["both.md", "only-a.md"]);
  assert.deepEqual(paths(plan.pull).sort(), ["only-b.md"]);
  assert.deepEqual(plan.deleteOnA, ["del-on-b.md"]);
  assert.deepEqual(paths(plan.conflicts).sort(), ["conflict.md"]);
  assert.equal(plan.nextFiles["both.md"].h, "new-a");
  assert.equal(plan.nextFiles["only-b.md"].h, "y");
});

test("HS-P9 单向镜像：同样跳过运行中会话、同样吃排除表、只删对端多出来的", () => {
  const sid = "01a28691-1038-71f5-8f3d-8a16de1ea085";
  const busyPath = ["agents/coder/projects/lifeos", "sessions", "20261218_" + sid + ".jsonl"].join("/");
  const plan = planOneWay({
    from: "a",
    a: { "same.md": entry("s"), "new.md": entry("n"), [busyPath]: entry("growing"), "reference/big.bin": entry("x") },
    b: { "same.md": entry("s"), "only-on-b.md": entry("o"), [busyPath]: entry("old") },
    busySessionIds: [sid],
  });
  assert.deepEqual(plan.push.map((item) => item.p), ["new.md"], "只推 a 有、b 没有或不同的");
  assert.deepEqual(plan.deleteOnB, ["only-on-b.md"], "b 多出来的才删");
  assert.deepEqual(plan.deleteOnA, [], "单向永不删源端");
  assert.equal(plan.skipped.length, 1);
  assert.equal(plan.skipped[0].p, busyPath, "运行中的会话文件不推不删");
  assert.equal(plan.nextFiles[busyPath], undefined, "也不写快照");
  assert.equal(plan.nextFiles["new.md"].h, "n");
  assert.equal(plan.nextFiles["reference/big.bin"], undefined, "排除表同样生效");
  const back = planOneWay({ from: "b", a: { "only-on-a.md": entry("x") }, b: { "same.md": entry("s") } });
  assert.deepEqual(back.pull.map((item) => item.p), ["same.md"]);
  assert.deepEqual(back.deleteOnA, ["only-on-a.md"]);
  assert.throws(() => planOneWay({ from: "c" }), /只能是 a 或 b/);
});

test("HS-O1 白名单：--minimal 只带骨架；裸前缀 `agents/` 会把 sessions 一起带上（所以字面命令不是 3 MB）", () => {
  assert.equal(ALLOW_ALL.isEmpty, true);
  assert.equal(ALLOW_ALL.includes("anything/at/all.md"), true, "默认全都要");
  const minimal = createInclusionProfile({ only: MINIMAL_ONLY });
  for (const keep of [
    "state/guest.db",
    "config/models.json",
    "users/u-1/user.json",
    "media/emoji/x.png",
    "agents/coder/agent.json",
    "agents/coder/identity.md",
    "agents/coder/avatar/avatar.webp",
    // 工具说明书两层都钉住（2026-12-18 architect 拍板）：真身在 Agent × project 层，
    // Agent 层保留同步能力（以后放别的东西）；断言两边各至少一条
    "agents/coder/projects/lifeos/tools/AGENTS.md",
    "agents/ops/tools/AGENTS.md",
    "agents/ops/projects/workspace/tools/AGENTS.md",
    "agents/ops/projects/workspace/tools/host-multidevice/AGENTS.md",
    "agents/ops/projects/workspace/tools/home-space/AGENTS.md",
    "agents/coder/projects/lifeos/project.json",
    "agents/coder/projects/lifeos/features/f-default/feature.json",
    "agents/coder/projects/lifeos/features/f-default/tasks/0070-x/task.md",
    "projects/lifeos/project.json",
  ]) {
    assert.equal(minimal.includes(keep), true, keep + " 应进骨架");
  }
  for (const drop of [
    "agents/coder/projects/lifeos/sessions/20261218_a.jsonl",
    "agents/coder/projects/lifeos/features/f-default/tasks/0070-x/05-收尾.md",
    "interaction-harness/protocol.md",
    "projects/lifeos/specs/code/backend/code.md",
    "attachments/a.png",
  ]) {
    assert.equal(minimal.includes(drop), false, drop + " 不该进骨架");
  }
  // 这条是给人看的：裸前缀会把 995 MB 的 sessions 带上，所以极简必须用 glob 表达
  const naive = createInclusionProfile({ only: ["agents/"] });
  assert.equal(naive.includes("agents/coder/projects/lifeos/sessions/20261218_a.jsonl"), true);
});

test("HS-O2 白名单与排除表正交：两个都可能拒，且排除表优先（白名单里也要排垃圾）", async () => {
  const root = await mkdtemp(join(tmpdir(), "hs-only-"));
  try {
    await mkdir(join(root, "state"), { recursive: true });
    await writeFile(join(root, "state", "guest.db"), "db");
    await writeFile(join(root, "state", "dev-ports.json"), "{}"); // 在白名单 prefix state/ 里，但排除表咬住
    await mkdir(join(root, "agents", "a", "projects", "p", "sessions"), { recursive: true });
    await writeFile(join(root, "agents", "a", "agent.json"), "{}");
    await writeFile(join(root, "agents", "a", "projects", "p", "sessions", "t_s.jsonl"), "{}");
    await mkdir(join(root, "attachments"), { recursive: true });
    await writeFile(join(root, "attachments", "a.png"), "png"); // 不在白名单里
    const inclusion = createInclusionProfile({ only: ["state/", "agents/"] });
    const scan = await scanHome(root, { hash: false, inclusion });
    const got = Object.keys(scan.files).sort();
    assert.deepEqual(got, [
      "agents/a/agent.json",
      "agents/a/projects/p/sessions/t_s.jsonl",
      "state/guest.db",
    ], "白名单命中的才进；dev-ports.json 被排除表咬住（即使白名单里有 state/）");
    assert.ok(scan.stats.notRequested > 0, "attachments/a.png 被白名单拒了（没要它）");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("HS-D1 变化分三档：普通文件 / 运行态 / SQLite 组（判据只看第一档）", () => {
  const d = summarizeDeltas({
    push: [{ p: "projects/lifeos/specs/a.md", s: 1 }, { p: "config/ui.json", s: 1 }, { p: "state/notices/x.json", s: 1 }],
    pull: [{ p: "agents/coder/agent.json", s: 1 }],
    deleteOnA: ["state/host-sync-state.json.lock"],
    deleteOnB: ["state/guest.db-wal"],
  });
  assert.equal(d.plainChanges, 3, "projects 下 1 + config 下 1 + agents 下 1");
  assert.equal(d.runtimeChanges, 2, "state/notices 与 state 下的锁文件");
  assert.equal(d.sqliteChanges, 1, "guest.db-wal 归到 SQLite 组（不归运行态）");
  assert.equal(d.push.total, 3);
  assert.equal(d.deleteOnB.total, 1);
});

test("HS-P10 权威端（--first）：冲突按权威端解，冲突清单仍记录（可审计）；非冲突项不受影响", () => {
  const input = {
    a: { "k.md": entry("mac"), "loser.md": entry("mac-only"), "both-changed.md": entry("a2"), "a-del-b-edit.md": entry("old") },
    b: { "k.md": entry("ai"), "loser.md": entry("b-new"), "both-changed.md": entry("b2"), "a-del-b-edit.md": entry("edited-on-b") },
    snapshot: {}, // 首次：判不出谁改的
  };
  // 无权威端：全冲突、不动
  const plain = planSync(input);
  assert.equal(plain.conflicts.length, 4);
  assert.deepEqual(plain.push, []);
  assert.deepEqual(plain.resolvedByFirst, undefined === plain.resolvedByFirst ? [] : plain.resolvedByFirst);
  // 权威端 = a：冲突动作全按 a 走，但清单仍记录 4 条（可审计）
  const byA = planSync({ ...input, first: "a" });
  assert.equal(byA.conflicts.length, 4, "冲突清单照出：人扫一眼能发现权威端不该赢的那条");
  assert.deepEqual(paths(byA.push).sort(), ["a-del-b-edit.md", "both-changed.md", "k.md", "loser.md"], "全部推 a 的版本");
  assert.deepEqual(byA.resolvedByFirst.map((item) => item.winner), ["a", "a", "a", "a"]);
  assert.equal(byA.nextFiles["k.md"].h, "mac");
  // 权威端 = b：反之（四条都拉 b 的版本；a-del-b-edit 是「a 删了但 b 改过」→ 按 b 拉回，不是删）
  const byB = planSync({ ...input, first: "b" });
  assert.deepEqual(paths(byB.pull).sort(), ["a-del-b-edit.md", "both-changed.md", "k.md", "loser.md"]);
  assert.deepEqual(byB.deleteOnA, [], "按 b 权威：b 的版本被拉回 a，不是删 a 侧");
  assert.equal(byB.nextFiles["k.md"].h, "ai");
  // 非冲突项（只有一边变）不受权威端影响：仍然走三方
  const mixed = planSync({
    a: { "one-side.md": entry("new") },
    b: { "one-side.md": entry("old") },
    snapshot: { "one-side.md": entry("old") },
    first: "b",
  });
  assert.deepEqual(paths(mixed.push), ["one-side.md"], "只有 a 变 → 照常推（first 不参与）");
  assert.equal(mixed.conflicts.length, 0);
  // 非法值直接抛
  assert.throws(() => planSync({ first: "c" }), /只能是 a 或 b/);
});

test("HS-P11 缺失条目解析：bsdtar/GNU 两种句式都认，其它错误行不混入", () => {
  const stderr = [
    "tar: agents/a/0005-视频文字提取工具：字幕-音频转文字/04-plan.md: Warning: Cannot stat: No such file or directory",
    "tar: agents/b/deep/架构/x.pptx: Cannot stat: No such file or directory",
    "tar: agents/c/权限不足.md: Cannot open: Permission denied",
    "tar: Exiting with failure status due to previous errors",
  ].join("\n");
  const got = missingPathsFromTarStderr(stderr);
  assert.deepEqual(got, [
    "agents/a/0005-视频文字提取工具：字幕-音频转文字/04-plan.md",
    "agents/b/deep/架构/x.pptx",
  ], "只认 No such file 的 Cannot stat；Permission denied 与总结行不混入");
  assert.deepEqual(missingPathsFromTarStderr(""), []);
  assert.deepEqual(missingPathsFromTarStderr("tar: Exiting with failure status"), []);
});

// ————————————————————————————————————————————————————————————
// 扫描与快照
// ————————————————————————————————————————————————————————————

test("HS-SC1 扫描：剪掉排除目录、记录 symlink/换行名、hash 稳定", async () => {
  const root = await mkdtemp(join(tmpdir(), "hs-scan-"));
  try {
    await mkdir(join(root, "reference", "big"), { recursive: true });
    await writeFile(join(root, "reference", "big", "a.txt"), "x");
    await mkdir(join(root, "agents/a/projects/p/features/f/tasks/0001-x/repo/src"), { recursive: true });
    await writeFile(join(root, "agents/a/projects/p/features/f/tasks/0001-x/repo/src/main.ts"), "code");
    await mkdir(join(root, "agents/a/projects/p/features/f/tasks/0001-x/home"), { recursive: true });
    await writeFile(join(root, "agents/a/projects/p/features/f/tasks/0001-x/home/doc.md"), "doc");
    await mkdir(join(root, "config"), { recursive: true });
    await writeFile(join(root, "config", "models.json"), "{}");
    await writeFile(join(root, "config", ".DS_Store"), "junk");
    await symlink("models.json", join(root, "config", "link.json"));
    await writeFile(join(root, "weird\nname.txt"), "n");
    await writeFile(join(root, "config", "损坏\uFFFD名.md"), "corrupted"); // 实测：pop-os 磁盘上有这类早期故障名

    const scan = await scanHome(root, { hash: true });
    assert.deepEqual(Object.keys(scan.files).sort(), [
      "agents/a/projects/p/features/f/tasks/0001-x/home/doc.md",
      "config/models.json",
    ], "排除目录与 repo 工作区都要剪掉");
    assert.ok(scan.stats.excluded >= 3);
    assert.deepEqual(scan.stats.unsupported.map((u) => u.why).sort(), ["corrupted-name-ufffd", "newline-in-name", "symlink"]);
    assert.equal(scan.files["config/models.json"].h, sha256OfBuffer(Buffer.from("{}")));
    assert.equal(scan.files["config/models.json"].s, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("HS-L1 单实例锁：活着的进程锁有效，进程没了或超时都算残留（可接管）", () => {
  const fresh = { pid: 1234, startedAt: 1_000_000 };
  // 活着且新鲜 → 有效锁
  assert.equal(lockIsStale(fresh, { nowMs: 1_000_000 + 60_000, isAlive: () => true }), false);
  // 进程不在 → 残留，可接管（并发跑过一次才发现，案例：两个实例互相 freeze/unfreeze）
  assert.equal(lockIsStale(fresh, { nowMs: 1_000_000 + 60_000, isAlive: () => false }), true);
  // 超过 TTL（默认 2h）→ 残留
  assert.equal(lockIsStale(fresh, { nowMs: 1_000_000 + 3 * 60 * 60 * 1000, isAlive: () => true }), true);
  // 内容缺失/损坏 → 当残留处理，不能因为锁文件坏掉就永久拒绝同步
  assert.equal(lockIsStale(undefined), true);
  assert.equal(lockIsStale({}), true);
  assert.equal(lockIsStale({ pid: "1234", startedAt: 1 }), true);
});

test("HS-SN1 快照读写：原子替换（不残留 tmp）、0600、坏 JSON 报错可见", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hs-state-"));
  try {
    const file = join(dir, "nested", "host-sync-state.json");
    assert.equal(await readSnapshot(file), undefined, "没有快照 = undefined（首次同步的正常分支）");
    await writeSnapshot(file, { a: "/a", b: "remote:/a", files: { "z.md": entry("h1"), "a.md": entry("h2") } });
    const back = await readSnapshot(file);
    assert.deepEqual(Object.keys(back.files), ["a.md", "z.md"], "键排序，diff 才稳定");
    assert.equal(back.version, 1);
    const mode = (await stat(file)).mode & 0o777;
    assert.equal(mode.toString(8), "600", "家目录里的状态文件必须是 0600，实际 " + mode.toString(8));
    assert.deepEqual(await readdir(join(dir, "nested")), ["host-sync-state.json"], "不许残留 tmp 文件");
    await writeFile(file, "{ not json");
    await assert.rejects(() => readSnapshot(file), /快照文件不是合法 JSON/);
    await writeSnapshot(file, { a: "/a", b: "remote:/a", files: {} });
    assert.deepEqual((await readSnapshot(file)).files, {});
    assert.equal((await readFile(file, "utf8")).endsWith("\n"), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
