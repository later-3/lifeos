// A2 · T5a：人的项目层并入 `agents/<id>/projects/<pid>/`；旧的用户层目录退场（不再建骨架、不再校验）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { checkHome } from "../src/home-check.ts";
import { registerGlobalProject } from "../src/project-registry.ts";
import { ensureOwnerEntity } from "../src/agents.ts";
import * as skeleton from "../src/project-skeleton.ts";

const TEST_OWNER = { kind: "user", id: "u-test-owner" };

const freshHome = async () => {
  const home = await mkdtemp(join(tmpdir(), "user-layer-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  return home;
};
const cleanup = (path) => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});

test("T5a-1 注册全局项目 → 人实体的项目层在 agents/<humanId>/projects/<pid>/（不是 users/ 侧）", async () => {
  const home = await freshHome();
  try {
    const entity = await ensureOwnerEntity();
    const ext = await mkdtemp(join(tmpdir(), "ul-ext-"));
    try {
      const project = await registerGlobalProject(ext, undefined, TEST_OWNER);
      const layer = join(home, "agents", entity.id, "projects", project.id);
      for (const sub of ["specs", "cases", "knowledge", "tools", "todo", "memory", "task-types", "sessions"]) {
        assert.ok((await stat(join(layer, sub)).catch(() => undefined))?.isDirectory() === true, `缺 ${sub}/`);
      }
      assert.ok((await stat(join(layer, "AGENTS.md")).catch(() => undefined))?.isFile() === true, "缺 AGENTS.md");
    } finally { await cleanup(ext); }
  } finally { await cleanup(home); }
});

test("T5a-2 没有 human 实体时注册项目不造假骨架（不为不存在的实体建目录）", async () => {
  const home = await freshHome();
  try {
    const ext = await mkdtemp(join(tmpdir(), "ul-ext-"));
    try {
      const project = await registerGlobalProject(ext, undefined, TEST_OWNER);
      for (const id of await readdir(join(home, "agents")).catch(() => [])) {
        const has = await stat(join(home, "agents", id, "agent.json")).catch(() => undefined);
        assert.ok(has !== undefined, `agents/${id} 缺 agent.json（假实体目录）`);
      }
      void project;
    } finally { await cleanup(ext); }
  } finally { await cleanup(home); }
});

test("T5a-3 home:check 不再校验旧 users/ 目录（新装零错误；遗留 users/ 缺结构也不报）", async () => {
  const home = await freshHome();
  try {
    const clean = await checkHome(home);
    assert.deepEqual(clean.errors.filter((line) => line.includes("users/")), [], "新装家目录没有 users/ 相关错误");
    await mkdir(join(home, "users", "xu"), { recursive: true });
    await writeFile(join(home, "users", "xu", "user.json"), JSON.stringify({ id: "xu", name: "xu" }), "utf8");
    const legacy = await checkHome(home);
    assert.deepEqual(legacy.errors.filter((line) => line.includes("用户层") || line.includes("users/")), [],
      "旧 users/ 遗留不再做结构校验（T5a 退场）");
  } finally { await cleanup(home); }
});

test("T5a-4 旧的用户层骨架函数已移除（不再导出 ensureUserLayer / ensureUserProjectLayer）", () => {
  assert.equal("ensureUserLayer" in skeleton, false);
  assert.equal("ensureUserProjectLayer" in skeleton, false);
});
