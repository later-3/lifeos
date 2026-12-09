// 协议分层与常驻预算（Task 0071）。
// 判据：核心协议里必须有行为准则五条；参考章节不得出现在核心；常驻总量有上界。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { buildPromptParts } from "../src/assembly.ts";
import { readFile } from "node:fs/promises";

async function homed() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-protocol-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  return home;
}

test("P1 行为准则五条在协议最前（前 40 行内可见「完成 = 发回执」）", async () => {
  const home = await homed();
  const text = await readFile(join(home, "interaction-harness", "protocol.md"), "utf8");
  const head = text.split("\n").slice(0, 40).join("\n");
  assert.match(head, /## 0 行为准则/, "行为准则必须在开头");
  assert.match(head, /完成 = 发回执/, "回执必须在最前面可见（Lost in the Middle：位置效应）");
});

test("P2 【分层】参考章节不在核心协议里，且给了按需路径", async () => {
  const home = await homed();
  const core = await readFile(join(home, "interaction-harness", "protocol.md"), "utf8");
  const reference = await readFile(join(home, "interaction-harness", "protocol-reference.md"), "utf8");
  for (const title of ["## 4 层级与作用域", "## 5 结构与说明文件", "## 12 动作与落点"]) {
    assert.ok(!core.includes(title), `${title} 不该在核心协议里（改回常驻 → 必红）`);
    assert.ok(reference.includes(title), `${title} 必须在参考文件里（否则内容丢了）`);
  }
  assert.match(core, /protocol-reference\.md/, "核心要给出参考文件的路径（否则 Agent 找不到）");
});

test("P3 【预算】常驻 harness 总量有上界（超了先合并或下沉，不许直接加）", async () => {
  const home = await homed();
  const parts = await buildPromptParts("lifeosagent", "workspace");
  const size = Buffer.byteLength(parts.harnessSection, "utf8");
  const LIMIT = 150 * 1024;   // 实测 2026-12-09：分层后约 135 KB；留余量但挡住反弹
  assert.ok(size <= LIMIT,
    `常驻 harness ${(size / 1024).toFixed(0)} KB 超过预算 ${LIMIT / 1024} KB——先合并或下沉，不要直接加规则`);
});
