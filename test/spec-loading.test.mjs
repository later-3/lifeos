// 规范分级加载（Task 0064）：required 缺省必读、显式 false 只给索引、feature 层被读到。
// 全部基于 buildPromptParts 的输出断言——不调模型、不起服务。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { buildPromptParts } from "../src/assembly.ts";

async function homed() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-spec-gate-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  return home;
}

/** 往某层 specs 写一份规范 + 它的 index.json。 */
async function writeSpecs(root, entries) {
  await mkdir(root, { recursive: true });
  const specs = [];
  for (const [file, body, extra = {}] of entries) {
    await writeFile(join(root, file), body, "utf8");
    specs.push({ id: file.replace(/\.md$/, ""), path: file, ...extra });
  }
  await writeFile(join(root, "index.json"), JSON.stringify({ schemaVersion: 1, specs }, null, 2), "utf8");
}

const MARK = {
  required: "REQUIRED-SPEC-BODY-7f3a",
  onDemand: "ONDEMAND-SPEC-BODY-9c1d",
  defaulted: "DEFAULTED-SPEC-BODY-2b8e",
  feature: "FEATURE-SPEC-BODY-5d4c",
};

test("S1 required:true 的正文进装配；required:false 的正文不进、只留一行索引", async () => {
  const home = await homed();
  await writeSpecs(join(home, "projects", "workspace", "specs"), [
    ["required.md", `# 必读\n\n${MARK.required}\n`, { required: true }],
    ["ondemand.md", `# 按需\n\n${MARK.onDemand}\n`, { required: false }],
  ]);
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.match(parts.harnessSection, new RegExp(MARK.required), "必读的正文必须在装配里");
  assert.doesNotMatch(parts.harnessSection, new RegExp(MARK.onDemand), "按需的正文不许进装配");
  assert.match(parts.harnessSection, /按需规范索引/, "要有一个按需索引段");
  assert.match(parts.harnessSection, /ondemand\.md/, "索引行要带路径，Agent 才知道去哪读");
});

test("S2 【活性·缺省】没写 required → 必须当必读（漏标不能导致纪律静默消失）", async () => {
  const home = await homed();
  await writeSpecs(join(home, "projects", "workspace", "specs"), [
    ["defaulted.md", `# 缺省\n\n${MARK.defaulted}\n`],
  ]);
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.match(parts.harnessSection, new RegExp(MARK.defaulted),
    "没写 required 时必须注入正文（缺省=必读；改成缺省按需 → 本条必红）");
});

test("S3 feature 层的 specs 被装配读到（此前完全没读）", async () => {
  const home = await homed();
  await writeSpecs(join(home, "projects", "lifeos", "features", "f-test", "specs"), [
    ["f.md", `# 需求规范\n\n${MARK.feature}\n`, { required: true }],
  ]);
  await writeFile(join(home, "projects", "lifeos", "features", "f-test", "feature.json"),
    JSON.stringify({ schemaVersion: 1, id: "f-test", title: "测试需求", projectId: "lifeos", members: [], tasks: [] }), "utf8");
  const parts = await buildPromptParts("lifeosagent", "lifeos", undefined, "f-test");
  assert.match(parts.harnessSection, new RegExp(MARK.feature),
    "feature 层 specs 必须进装配（删掉 feature 那一段 → 本条必红）");
});

test("S4 同一份文件被同一层索引重复登记时只处理一次", async () => {
  const home = await homed();
  const root = join(home, "projects", "workspace", "specs");
  await mkdir(root, { recursive: true });
  await writeFile(join(root, "same.md"), "# 同源\n\nSHARED-BODY-4a2f\n", "utf8");
  await writeFile(join(root, "index.json"), JSON.stringify({
    schemaVersion: 1,
    specs: [
      { id: "same-a", path: "same.md", required: false },
      { id: "same-b", path: "same.md", required: false },
    ],
  }), "utf8");
  const parts = await buildPromptParts("lifeosagent", "workspace");
  const hits = parts.harnessSection.split("same.md").length - 1;
  assert.equal(hits, 1, `索引行只应出现一次，实际 ${hits} 次（seenSpecs 按绝对路径去重失效）`);
});
