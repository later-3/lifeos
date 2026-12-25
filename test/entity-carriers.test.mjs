// T7 防再犯：entity-carriers 结构测试（真仓 + 真 home）与活性（临时夹具违规样本必红）。
//
// 判据本体在 `src/entity-carriers.ts`（与 `pnpm entities:check` 门禁同一实现）。
// 形态仿 frontend/test/user-tree-static.test.mjs：读文件 + grep 断言，沙箱内可跑。
// 真家目录读取 EPERM → skipped（不假绿）；活性用临时夹具放违规样本，逐条断言必红。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entityCarrierReport } from "../src/entity-carriers.ts";
import { resolveHome } from "../src/home.ts";

const REPO_SRC = new URL("../src/", import.meta.url).pathname;

test("T7 真仓 + 真家目录：entity-carriers 零问题（skipped 只许 EPERM 注明）", async () => {
  const report = await entityCarrierReport({ srcRoot: REPO_SRC, home: resolveHome() });
  assert.deepEqual(
    report.issues,
    [],
    `真仓/真家目录出现载体回归：${JSON.stringify(report.issues, null, 2)}`,
  );
  // skipped 必须写明原因（EPERM/目录缺失），不允许无说明的跳过
  for (const entry of report.skipped) assert.match(entry, /(EPERM|目录)/, `skipped 未注明原因：${entry}`);
  if (report.skipped.length > 0) console.log(`[entity-carriers] skipped：\n${report.skipped.map((s) => `  - ${s}`).join("\n")}`);
});

// ── 活性：临时夹具放违规样本 → 对应条目必红；干净夹具 → 零问题 ─────────────────────────

const EXEMPTION_LINE = 'if (agentKindOf(agent) !== "ai") { counter.n += 1; continue; }';

/** 干净基线：src 只有 main.ts（含 setAgentAvatar）与 home-check.ts（含人实体豁免）；home 空。 */
async function makeFixture(name) {
  const home = await mkdtemp(join(tmpdir(), "lifeos-t7-home-"));
  const srcRoot = await mkdtemp(join(tmpdir(), "lifeos-t7-src-"));
  await mkdir(join(home, "agents", "a1"), { recursive: true });
  await writeFile(join(home, "agents", "a1", "identity.md"), "# 身份\n\n## 我是谁\n\n- 角色：测试\n", "utf8");
  await mkdir(join(srcRoot, "migrations"), { recursive: true });
  await writeFile(join(srcRoot, "main.ts"), 'const home = resolveHome();\n', "utf8");
  await writeFile(join(srcRoot, "server.ts"), 'await setAgentAvatar(entity.id, buffer); // 头像写入唯一实现 avatar.ts\n', "utf8");
  await writeFile(join(srcRoot, "home-check.ts"), `export function check() {\n  ${EXEMPTION_LINE}\n}\n`, "utf8");
  try { await rm(join(srcRoot, name), { force: true }); } catch { /* 不存在 */ }
  return { home, srcRoot };
}

const expectIssue = async (name, mutate, wantId) => {
  const { home, srcRoot } = await makeFixture(name);
  try {
    await mutate({ home, srcRoot });
    const report = await entityCarrierReport({ srcRoot, home });
    assert.ok(
      report.issues.some((issue) => issue.id === wantId),
      `变异「${name}」必须触发 ${wantId}，实际：${JSON.stringify(report.issues)}`,
    );
    // 基线（同一夹具未变异时）应零问题——放变异前先证明基线干净
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(srcRoot, { recursive: true, force: true });
  }
};

test("活性基线：干净夹具 → 零问题（每个变异的红都由变异本身引起）", async () => {
  const { home, srcRoot } = await makeFixture("baseline");
  try {
    const report = await entityCarrierReport({ srcRoot, home });
    assert.deepEqual(report.issues, [], JSON.stringify(report.issues));
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(srcRoot, { recursive: true, force: true });
  }
});

test("活性 E1 → 红：src 出现 readProfile", async () => {
  await expectIssue("E1", async ({ srcRoot }) => {
    await writeFile(join(srcRoot, "legacy-profile.ts"), "export async function readProfile() { return undefined; }\n", "utf8");
  }, "E1");
});

test("活性 E2 → 红：src 非注释代码读 user.json（迁移/探针/裁剪模式之外）", async () => {
  await expectIssue("E2", async ({ srcRoot }) => {
    await writeFile(join(srcRoot, "service.ts"), 'export async function load() { return readFile("users/u-x/user.json", "utf8"); }\n', "utf8");
  }, "E2");
});

test("活性 E2 → 不红：注释里提 user.json 不算（文档提示合法）", async () => {
  const { home, srcRoot } = await makeFixture("E2-comment");
  try {
    await writeFile(join(srcRoot, "note.ts"), '// 旧的 users/<id>/user.json 已退场——不再读任何第二份载体。\n', "utf8");
    const report = await entityCarrierReport({ srcRoot, home });
    assert.deepEqual(report.issues.filter((issue) => issue.id === "E2"), [], JSON.stringify(report.issues));
  } finally {
    await rm(home, { recursive: true, force: true });
    await rm(srcRoot, { recursive: true, force: true });
  }
});

test("活性 E3 → 红：identity.md 首行不是「# 身份」", async () => {
  await expectIssue("E3", async ({ home }) => {
    await writeFile(join(home, "agents", "a1", "identity.md"), "# a1 — 助手\n\n## 我是谁\n", "utf8");
  }, "E3");
});

test("活性 E4 → 红：identity.md 出现「- 名称」行", async () => {
  await expectIssue("E4", async ({ home }) => {
    await writeFile(join(home, "agents", "a1", "identity.md"), "# 身份\n\n- 名称：a1\n- 角色：测试\n", "utf8");
  }, "E4");
});

test("活性 E5 → 红：server.ts 不再走 setAgentAvatar（头像绕开 avatar.ts）", async () => {
  await expectIssue("E5", async ({ srcRoot }) => {
    await writeFile(join(srcRoot, "server.ts"), 'await writeAvatarFile("users/u-x/avatar.png", buffer);\n', "utf8");
  }, "E5");
});

test("活性 E6 → 红：home 出现 memory/user 目录", async () => {
  await expectIssue("E6", async ({ home }) => {
    await mkdir(join(home, "memory", "user", "default"), { recursive: true });
    await writeFile(join(home, "memory", "user", "default", "note.md"), "旧用户记忆", "utf8");
  }, "E6");
});

test("活性 E7 → 红：home 出现 users 目录（项目层/档案第二套）", async () => {
  await expectIssue("E7", async ({ home }) => {
    await mkdir(join(home, "users", "u-x", "projects", "p1"), { recursive: true });
    await writeFile(join(home, "users", "u-x", "projects", "p1", "AGENTS.md"), "x\n", "utf8");
  }, "E7");
});

test("活性 E8 → 红：main.ts 回填旧用户层", async () => {
  await expectIssue("E8", async ({ srcRoot }) => {
    await writeFile(join(srcRoot, "main.ts"), 'import { backfillUserLayer } from "./user-layer-backfill.ts";\nawait backfillUserLayer(home);\n', "utf8");
  }, "E8");
});

test("活性 E9 → 红：home-check 的人实体豁免被删（默认 Task(daily) 校验落到人头上）", async () => {
  await expectIssue("E9", async ({ srcRoot }) => {
    await writeFile(join(srcRoot, "home-check.ts"), 'export function check() {\n  // 豁免没了\n}\n', "utf8");
  }, "E9");
});
