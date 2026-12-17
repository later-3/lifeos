// 0064 · 用户也是 Agent：人实体骨架 + 用户使用规范（单一来源 + /help 顶部一节）。
//
// 覆盖：
// - A1：`GET /api/entities`（触发 ensure）后 owner 人实体有 identity/specs/cases/flywheel/memory；**重复调用不覆盖**；
// - A2：人版 identity 与 AI 模板明显不同（无"人格/协作边界"，有"我怎么用"）；
// - A3：`/help` 顶部能看到用户使用规范（三条关键要求）；
// - A4：规范正文**只在一个文件里**（扫描产品文件；测试自身不算正文）；
// - A5：`home:check` 对带骨架的人实体仍绿。
//
// 活性（A6，testing 2.4）：把 `ensureHumanSkeleton` 的 create-only（`wx`）改成覆盖写 →
// A1 的"不覆盖"必红（实测后还原）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";
import { checkHome } from "../src/home-check.ts";
import { ensureOwnerEntity } from "../src/agents.ts";
import { ensureOwnerUser } from "../src/identity.ts";

let home;
let server;
let base;
let ownerId;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-user-norms-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
  ownerId = ensureOwnerUser().id;
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

const api = async (path) => {
  const response = await fetch(`${base}${path}`);
  const text = await response.text();
  let body;
  try { body = text === "" ? undefined : JSON.parse(text); } catch { body = text; }
  return { status: response.status, body };
};
const exists = async (path) => (await stat(path).catch(() => undefined)) !== undefined;

test("A1：GET /api/entities 触发 ensure → 人实体有 identity/specs/cases/flywheel/memory；重复调用不覆盖", async () => {
  const listed = await api("/api/entities");
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const human = listed.body.items.find((item) => item.id === ownerId);
  assert.ok(human !== undefined, "名册里有 owner");
  assert.equal(human.kind, "human");

  const dir = join(home, "agents", ownerId);
  for (const file of ["identity.md", "flywheel.md", join("specs", "AGENTS.md"), join("specs", "index.json"), join("cases", "AGENTS.md"), join("memory", "AGENTS.md")]) {
    assert.equal(await exists(join(dir, file)), true, `人实体缺骨架文件：${file}`);
  }

  // 用户改过的内容：再触发一次 ensure，一个字都不能动。
  const identityPath = join(dir, "identity.md");
  const edited = `${await readFile(identityPath, "utf8")}\n\n## 我自己的补充\n\n- 只写我自己的话。\n`;
  await writeFile(identityPath, edited);
  await api("/api/entities");
  await ensureOwnerEntity();
  assert.equal(await readFile(identityPath, "utf8"), edited, "重复调用不得覆盖用户改过的 identity.md");

  // 幂等侧面：agent.json 也没被重写（created=false 的路径不触碰身份记录）。
  const record = JSON.parse(await readFile(join(dir, "agent.json"), "utf8"));
  assert.equal(record.kind, "human");
});

test("A2：人版 identity 与 AI 模板明显不同（无「人格/协作边界」，有「我怎么用」）", async () => {
  await ensureOwnerEntity();
  const humanIdentity = await readFile(join(home, "agents", ownerId, "identity.md"), "utf8");
  assert.match(humanIdentity, /我怎么用/, "人版要有「我怎么用这个系统」");
  assert.doesNotMatch(humanIdentity, /人格/, "人版不是 AI 模板（没有「人格」段）");
  assert.doesNotMatch(humanIdentity, /协作边界/, "人版不是 AI 模板（没有「协作边界」段）");

  const aiIdentity = await readFile(join(home, "agents", "lifeosagent", "identity.md"), "utf8");
  assert.match(aiIdentity, /人格/, "对照：AI 模板确实有「人格」段（两边结构不同）");
  assert.notEqual(humanIdentity, aiIdentity);
});

test("A3：/help 顶部一节是用户使用规范（密钥/来源/后果自负三条都在），且接入说明仍在", async () => {
  const page = await api("/help");
  assert.equal(page.status, 200);
  const body = page.body;
  assert.ok(body.startsWith("# 用户使用规范"), "用户使用规范在最顶部（第 1 节）");
  assert.match(body, /不要把密钥、密码、token 贴进对话/);
  assert.match(body, /转述外部内容要说明来源/);
  assert.match(body, /后果由你承担/);
  // 接入说明仍在（拼接在后半段），且 base 已填。
  assert.ok(body.includes("/api/guest/register"), "接入说明没丢");
  assert.ok(body.includes(base), "base 动态填好");
});

test("A4：用户规范正文只在一个文件里（产品文件扫描；测试不算正文）", async () => {
  // 扫描范围 = **产品表面**（会被人读到/产出的东西）：源码、前端、文档、README、脚本。
  // 排除 `test/`（断言里当然会引用正文）、`.lifeos/`（案例/规范**允许引用**正文——
  // 它们不是第二份"说明书"；把引用也禁掉等于不许写案例）。
  const markers = ["转述外部内容要说明来源", "后果由你承担"];
  const roots = [
    join(process.cwd(), "src"),
    join(process.cwd(), "frontend", "src"),
    join(process.cwd(), "docs"),
    join(process.cwd(), "scripts"),
  ];
  const files = [join(process.cwd(), "README.md"), join(process.cwd(), "README.zh-CN.md")];
  const walk = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (entry.name.startsWith(".")) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) { await walk(full); continue; }
      if (!/\.(md|ts|mjs|txt)$/.test(entry.name)) continue;
      files.push(full);
    }
  };
  for (const root of roots) await walk(root);

  const hits = [];
  for (const file of files) {
    const text = await readFile(file, "utf8").catch(() => "");
    if (markers.some((marker) => text.includes(marker))) {
      hits.push(relative(process.cwd(), file).split(sep).join("/"));
    }
  }
  assert.deepEqual(hits, ["src/user-norms.md"], `规范正文只能出现在 src/user-norms.md，实际：${JSON.stringify(hits)}`);
});

test("A5：带骨架的人实体不触发 home:check 的红（T1 的 human 豁免仍然成立）", async () => {
  await ensureOwnerEntity();
  const report = await checkHome(home);
  assert.ok(report.checked > 0, "检查真的跑了");
  const aboutHuman = report.errors.filter((line) => line.includes(`agents/${ownerId}`));
  assert.deepEqual(aboutHuman, [], `人实体骨架不应报错：\n${aboutHuman.join("\n")}`);
});
