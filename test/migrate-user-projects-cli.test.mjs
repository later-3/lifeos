// A4 · M2 项目层并入脚本（scripts/migrate-user-projects.mjs）的真入口冒烟。
//
// 锁四件事：
// ① `--dry-run` 列清单（范围 pid / 缺的目标 / 要建的骨架 / 非模板文件）且不写任何东西；
// ② `--apply` 调 ensureAgentProjectLayer 建骨架（12 文件/pid）+ 只搬非模板真实内容（AGENTS.md 模板不搬）、
//    不写 project.json、源侧保留；
// ③ 幂等：再跑 `--apply` 新建清单为空；
// ④ 参数错误 exit 2（--dry-run 与 --apply 互斥 / 未知参数）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(process.cwd(), "scripts", "migrate-user-projects.mjs");
const OWNER = "u-11111111-2222-3333-4444-555555555555";

async function makeHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-m2-"));
  // 只需协议 skeleton（ensureAgentProjectLayer 的文字从这儿取）；不用整份 installHome（省 20s+/用例）。
  await cp(join(process.cwd(), ".lifeos", "interaction-harness", "skeleton"),
    join(home, "interaction-harness", "skeleton"), { recursive: true });
  await mkdir(join(home, "agents", OWNER), { recursive: true });
  await writeFile(join(home, "agents", OWNER, "agent.json"), JSON.stringify({
    schemaVersion: 1, id: OWNER, name: "xu", kind: "human",
  }), "utf8");
  for (const pid of ["alpha", "beta"]) {
    const dir = join(home, "users", OWNER, "projects", pid);
    for (const rel of ["AGENTS.md", "daily/AGENTS.md", "knowledge/AGENTS.md", "todo/AGENTS.md", "tools/AGENTS.md"]) {
      await mkdir(join(dir, rel.split("/")[0] === "AGENTS.md" ? "." : rel.split("/")[0]), { recursive: true });
      await writeFile(join(dir, rel), `# template ${pid} ${rel}\n`, "utf8");
    }
  }
  // 非模板真实内容：应被搬（create-only），且不出现在模板 AGENTS.md 的搬运里。
  await writeFile(join(home, "users", OWNER, "projects", "alpha", "knowledge", "note.md"), "真实笔记\n", "utf8");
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

test("M2 CLI --help：打印用法 exit 0", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-m2-help-"));
  try {
    const r = cli(["--help"], home);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /--dry-run/);
    assert.match(r.stdout, /--apply/);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("M2 CLI --dry-run：列清单且不写任何东西", async () => {
  const home = await makeHome();
  try {
    const r = cli(["--dry-run"], home);
    assert.equal(r.code, 0, r.stderr);
    const out = outOf(r);
    assert.equal(out.mode, "dry-run");
    assert.equal(out.ownerId, OWNER);
    assert.deepEqual(out.pids, ["alpha", "beta"]);
    assert.deepEqual(out.missingTargets, ["alpha", "beta"]);
    assert.deepEqual(out.skeletonToCreate.alpha, [
      "AGENTS.md", "concept-space.md", "flywheel.md", "specs/AGENTS.md", "specs/index.json",
      "cases/AGENTS.md", "knowledge/AGENTS.md", "tools/AGENTS.md", "todo/AGENTS.md",
      "task-types/AGENTS.md", "memory/AGENTS.md", "sessions/AGENTS.md",
    ]);
    assert.deepEqual(out.nonTemplateFiles, ["alpha/knowledge/note.md"], "非模板文件只列 AGENTS.md 以外的");
    assert.equal(existsSync(join(home, "agents", OWNER, "projects", "alpha")), false, "--dry-run 不建目录");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("M2 CLI --apply：建 2 个骨架（12 文件/pid）+ 搬非模板 + 不写 project.json + 源侧保留", async () => {
  const home = await makeHome();
  try {
    const r = cli(["--apply"], home);
    assert.equal(r.code, 0, r.stderr);
    const out = outOf(r);
    assert.equal(out.mode, "apply");
    assert.equal(out.summary.pids, 2);
    assert.equal(out.summary.newProjectDirs, 2);
    assert.ok(out.newFiles.includes(`agents/${OWNER}/projects/alpha/AGENTS.md`), "AGENTS.md 骨架已建");
    assert.ok(out.newFiles.includes(`agents/${OWNER}/projects/alpha/sessions/AGENTS.md`), "sessions 骨架已建");
    assert.deepEqual(out.copiedNonTemplateFiles, [`agents/${OWNER}/projects/alpha/knowledge/note.md`]);
    for (const pid of ["alpha", "beta"]) {
      const dir = join(home, "agents", OWNER, "projects", pid);
      assert.equal((await stat(join(dir, "AGENTS.md"))).isFile(), true);
      assert.equal(existsSync(join(dir, "project.json")), false, "不写 project.json");
      assert.equal(existsSync(join(home, "users", OWNER, "projects", pid, "AGENTS.md")), true, "源侧保留");
    }
    assert.equal(await readFile(join(home, "agents", OWNER, "projects", "alpha", "knowledge", "note.md"), "utf8"), "真实笔记\n");
    assert.equal(await readFile(join(home, "agents", OWNER, "projects", "alpha", "AGENTS.md"), "utf8"),
      await readFile(join(home, "interaction-harness", "skeleton", "layer-project.md"), "utf8"),
      "骨架文字来自协议 skeleton 模板（不是从源侧 AGENTS.md 搬的）");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("M2 CLI --apply 幂等：第二次 newFiles/newDirs 为空", async () => {
  const home = await makeHome();
  try {
    assert.equal(cli(["--apply"], home).code, 0);
    const again = cli(["--apply"], home);
    assert.equal(again.code, 0, again.stderr);
    const out = outOf(again);
    assert.equal(out.summary.newFiles, 0);
    assert.equal(out.summary.newDirs, 0);
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("M2 CLI 参数错误：互斥 / 未知参数 → exit 2", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-m2-args-"));
  try {
    const both = cli(["--dry-run", "--apply"], home);
    assert.equal(both.code, 2);
    assert.match(both.stderr, /--dry-run 与 --apply 只能给一个/);
    const unknown = cli(["--nope"], home);
    assert.equal(unknown.code, 2);
    assert.match(unknown.stderr, /未知参数/);
  } finally { await rm(home, { recursive: true, force: true }); }
});
