// 家目录安装语义：模板整树复制；已有内容 → 只提醒不动；空目录视为可安装；占位文件不进家目录。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readdir, readFile, writeFile, access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { checkHome } from "../src/home-check.ts";
import { writeFileAt } from "../src/home-sync.ts";

async function tempPath(prefix) {
  const base = await mkdtemp(join(tmpdir(), prefix));
  const target = join(base, "home");
  await access(target).catch(() => undefined);
  return target;
}

test("家目录不存在 → 从 .lifeos 模板整树复制并写收据", async () => {
  const home = await tempPath("lifeos-install-");
  const result = await installHome(process.cwd(), home);
  assert.equal(result.status, "installed");
  assert.ok(result.items.length > 0);
  for (const file of [
    "interaction-harness/protocol.md",
    "interaction-harness/AGENTS.md",
    "agents/lifeosagent/agent.json",
    "agents/lifeosagent/AGENTS.md",
    "agents/lifeosagent/projects/workspace/AGENTS.md",
    "agents/lifeosagent/projects/workspace/flywheel.md",
    "agents/lifeosagent/projects/workspace/concept-space.md",
    "agents/lifeosagent/projects/workspace/sessions",
    "agents/lifeosagent/projects/workspace/specs/index.json",
    "agents/lifeosagent/projects/workspace/features/f-default/feature.json",
    "agents/lifeosagent/projects/workspace/features/f-default/tasks/0001-default/task.md",
    "agents/lifeosagent/projects/workspace/features/f-default/tasks/0001-default/daily/AGENTS.md",
    "agents/lifeosagent/projects/lifeos/features/f-default/tasks/0001-default/task.md",
    "projects/workspace/project.json",
    "projects/workspace/flywheel.md",
    "projects/workspace/specs/index.json",
    "projects/lifeos/project.json",
    "projects/lifeos/specs/index.json",
    "interaction-harness/skeleton/layer-project.md",
    "interaction-harness/task-types/daily/template.json",
    "install-receipt.json",
  ]) await access(join(home, file));
  // 顶层 projects 是共享层，必须随模板安装；logs/runtime 仍不建
  for (const gone of ["logs", "runtime"]) {
    await assert.rejects(access(join(home, gone)), "家目录不该建 " + gone + "/");
  }
  const receipt = JSON.parse(await readFile(join(home, "install-receipt.json"), "utf8"));
  assert.equal(receipt.schemaVersion, 1);
  assert.equal(receipt.template, ".lifeos");
  assert.ok(receipt.items.some((item) => item.path === "interaction-harness/protocol.md"));
});

test(".gitkeep 占位文件不复制进家目录", async () => {
  const home = await tempPath("lifeos-gitkeep-");
  await installHome(process.cwd(), home);
  const keepers = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(join(dir, entry.name));
      else if (entry.name === ".gitkeep") keepers.push(join(dir, entry.name));
    }
  }
  await walk(home);
  assert.deepEqual(keepers, []);
});

test("家目录已有内容 → exists，且不改动任何文件", async () => {
  const home = await tempPath("lifeos-exists-");
  await mkdir(home, { recursive: true });
  const marker = join(home, "my-stuff.txt");
  await writeFile(marker, "用户数据");
  const result = await installHome(process.cwd(), home);
  assert.equal(result.status, "exists");
  assert.equal(await readFile(marker, "utf8"), "用户数据");
  await access(join(home, "install-receipt.json")).then(
    () => assert.fail("不应写入安装收据"),
    () => undefined,
  );
});

test("家目录存在但为空 → 视为可安装", async () => {
  const home = await tempPath("lifeos-empty-");
  await mkdir(home, { recursive: true });
  const result = await installHome(process.cwd(), home);
  assert.equal(result.status, "installed");
});

test("安装后：默认 Task 与 LifeOS 项目身份（仓库路径占位已替换）", async () => {
  const home = await tempPath("lifeos-install-check-");
  await installHome(process.cwd(), home);
  const project = JSON.parse(await readFile(join(home, "projects", "lifeos", "project.json"), "utf8"));
  assert.equal(project.path, process.cwd(), "project.json 的 path 应为安装时的仓库根");
  const task = await readFile(join(home, "agents", "lifeosagent", "projects", "workspace", "features", "f-default", "tasks", "0001-default", "task.md"), "utf8");
  assert.match(task, /^ID: 0001$/m);
  assert.match(task, /^类型：daily$/m);
});

test("安装出来的家目录通过结构校验（协议 §5、§6）", async () => {
  const home = await tempPath("lifeos-install-valid-");
  await installHome(process.cwd(), home);
  const report = await checkHome(home);
  assert.deepEqual(report.errors, [], "结构错误：\n" + report.errors.join("\n"));
});

// —— #139 · 0041：只在安装副本存在 / overwrite 分诊 ——
import { execFileSync } from "node:child_process";
const git = (args, cwd, env = {}) => {
  try { return execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...env } }); } catch { return ""; }
};
/** mini 双仓环境：模板与 home 各自 git init + commit（显式日期，保证分诊可判）。 */
async function miniEnv(prefix, tplBody, homeBody, tplDate, homeDate) {
  const templateRoot = await mkdtemp(join(tmpdir(), prefix + "-tpl-"));
  const home = await mkdtemp(join(tmpdir(), prefix + "-home-"));
  await writeFileAt(join(templateRoot, "projects", "lifeos", "specs", "note.md"), tplBody);
  await writeFileAt(join(home, "projects", "lifeos", "specs", "note.md"), homeBody);
  for (const [dir, date] of [[templateRoot, tplDate], [home, homeDate]]) {
    git(["init"], dir);
    git(["add", "."], dir);
    git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "base"], dir,
      { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  }
  return { templateRoot, home };
}
const extraOf = (report, name) => report.errors.filter((line) => line.includes(name));

const D1 = "2026-12-14T00:00:00+00:00";
const D2 = "2026-12-15T00:00:00+00:00";

test("#139：安装副本里多出同步范围内的 spec → 红且指名文件与下一步（extra：静默不分发）", async () => {
  const home = await tempPath("lifeos-extra-spec-");
  await installHome(process.cwd(), home);
  await writeFileAt(join(home, "projects", "lifeos", "specs", "robot-car-control.md"), "# 只在 home 的规范\n");
  const report = await checkHome(home);
  const hit = extraOf(report, "robot-car-control.md");
  assert.equal(hit.length, 1, "应恰好一条指名该文件的错误：\n" + report.errors.join("\n"));
  assert.match(hit[0], /别的机器\/Agent 读不到它/, "要点名真实风险（静默不分发，不是回滚）");
  assert.match(hit[0], /搬进仓库模板/, "要给下一步：搬进模板");
  assert.match(hit[0], /或删除/, "要给下一步：或删除");
  assert.ok(report.warnings.some((line) => line.includes("模板根：")), "比对基准要可见：" + report.warnings.join("；"));
});

test("#139 overwrite 红a：home 仓有未提交改动（现场写入）→ 红", async () => {
  const { templateRoot, home } = await miniEnv("lifeos-ow-dirty-", "模板 v1\n", "home v1\n", D1, D1);
  await writeFileAt(join(home, "projects", "lifeos", "specs", "note.md"), "home v2 现场改动（未提交）\n");
  const report = await checkHome(home, { templateRoot });
  const hit = extraOf(report, "specs/note.md");
  assert.equal(hit.length, 1, "应恰好一条 overwrite 红：\n" + report.errors.join("\n"));
  assert.match(hit[0], /未提交改动/, "要点名证据：");
  assert.match(hit[0], /下次 home:sync --apply 会覆盖掉它/);
});

test("#139 overwrite 红 b：home 仓已提交且晚于模板（已定案的写入）→ 红", async () => {
  const { templateRoot, home } = await miniEnv("lifeos-ow-committed-", "模板 v1（旧）\n", "home v2（新）\n", D1, D2);
  const report = await checkHome(home, { templateRoot });
  const hit = extraOf(report, "specs/note.md");
  assert.equal(hit.length, 1, "应恰好一条 overwrite 红：\n" + report.errors.join("\n"));
  assert.match(hit[0], /最后提交晚于模板/, "要点名证据：");
});

test("#139 overwrite 提示：模板比 home 新（还没 sync）→ 不红，提示先 sync", async () => {
  const { templateRoot, home } = await miniEnv("lifeos-ow-stale-", "模板 v2（新）\n", "home v1（旧）\n", D2, D1);
  const report = await checkHome(home, { templateRoot });
  assert.deepEqual(extraOf(report, "specs/note.md"), [], "模板更新是正常态，不该红：\n" + report.errors.join("\n"));
  assert.ok(
    report.warnings.some((line) => line.includes("specs/note.md") && line.includes("home:sync --apply")),
    "要提示先 sync：" + report.warnings.join("；"),
  );
});

test("#139：home 非 git 仓 → overwrite 降级为提示（保守，不指控）", async () => {
  const home = await tempPath("lifeos-diff-spec-");
  await installHome(process.cwd(), home);
  await writeFileAt(join(home, "projects", "lifeos", "specs", "AGENTS.md"), "# 本地临时改动（模板也有这个文件）\n");
  const report = await checkHome(home);
  assert.deepEqual(report.errors, [], "降级不该红：\n" + report.errors.join("\n"));
  assert.ok(
    report.warnings.some((line) => line.includes("AGENTS.md") && line.includes("home:sync --apply")),
    "降级要给提示：" + report.warnings.join("；"),
  );
});

test("#139：home 不存在 → 跳过（warning，不算失败）", async () => {
  const base = await mkdtemp(join(tmpdir(), "lifeos-nohome-"));
  const home = join(base, "not-installed");
  const report = await checkHome(home);
  assert.deepEqual(report.errors, [], "home 不存在不该有错误：\n" + report.errors.join("\n"));
  assert.ok(report.warnings.some((line) => line.includes("家目录不存在")), "跳过本身要可见：" + report.warnings.join("；"));
});

test("#139：模板里不存在的 pid（用户运行项目）的 specs 不报——sync 无源可拷不会碰它", async () => {
  const home = await tempPath("lifeos-user-proj-");
  await installHome(process.cwd(), home);
  await writeFileAt(join(home, "projects", "ziji-my-own", "specs", "AGENTS.md"), "# 用户自己项目的规范（模板里没有 ziji-my-own）\n");
  const report = await checkHome(home);
  // 只看本门禁的错误（extra 类文案）：ziji-my-own 目录不全触发的既有结构检查噪音与本测试无关。
  const extraHits = report.errors.filter((line) => line.includes("只在安装副本存在") || line.includes("比模板新"));
  assert.deepEqual(
    extraHits.filter((line) => line.includes("ziji-my-own")), [],
    "用户运行项目的 specs 不是模板管理对象，报了就是误伤：\n" + extraHits.join("\n"),
  );
});

test("#139：模板根不存在 → 该段静默跳过（门禁失效形态要可见）", async () => {
  const home = await tempPath("lifeos-extra-spec2-");
  await installHome(process.cwd(), home);
  await writeFileAt(join(home, "projects", "lifeos", "specs", "robot-car-control.md"), "# x\n");
  const report = await checkHome(home, { templateRoot: join(home, "no-such-template") });
  assert.equal(report.errors.filter((line) => line.includes("robot-car-control.md")).length, 0, "模板根缺失时该段失效");
  assert.ok(report.warnings.some((line) => line.includes("门禁未生效")), "失效要可见且要说门禁未生效：" + report.warnings.join("；"));
});
