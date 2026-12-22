// 装配层 · 身份基本信息（Task 0004 · S1）：`agent.json` 的 name/description/kind → preamble 第一行。
//
// 被钉的行为（01-background.md §2.1/§2.2）：
// - 逐字格式 `你是 <name>（id: <id>；<kind 措辞>）。<description>`，插在 identity.md **之前**、仍在 `<lifeos_identity>` 内；
// - `kind: "human"` → 「用户实体」，其余 → 「AI Agent」；
// - `description` 空 → 第二句整句省略（不留空行、不留空括号）；
// - `agent.json` 缺失 → 该行跳过 + warn，**不阻断装配**（identity 仍在）。
// 全部基于临时家目录与文件断言——不调用模型（specs/code/testing 2.25 / 2.1）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { buildPromptParts } from "../src/assembly.ts";
import { flushLogs, logsDir } from "../src/logging.ts";

async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-assembly-identity-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  return home;
}

const agentJsonPath = (home) => join(home, "agents", "lifeosagent", "agent.json");
const identityPath = (home) => join(home, "agents", "lifeosagent", "identity.md");

async function writeAgentJson(home, record) {
  await writeFile(agentJsonPath(home), JSON.stringify(record, null, 2) + "\n");
}

// A1：name + description 进 preamble；且排在 identity.md 正文**之前**（活性：去掉读 agent.json → 必红）。
test("A1 身份基本信息：name 与 description 进 preamble，且在 identity 正文之前", async () => {
  const home = await freshHome();
  const parts = await buildPromptParts("lifeosagent", "workspace");
  const line = "你是 Life Agent（id: lifeosagent；AI Agent）。Life OS 的默认 Agent";
  assert.ok(parts.customPrompt.includes(line), `preamble 含基本信息一行，实际：${parts.customPrompt.slice(0, 200)}`);
  const lineAt = parts.customPrompt.indexOf(line);
  const identityAt = parts.customPrompt.indexOf("# Life Agent");
  assert.ok(identityAt > 0, "identity.md 的正文也在 preamble 里");
  assert.ok(lineAt < identityAt, "基本信息一行必须在 identity.md 正文之前");
});

// A2：没有 description → 第二句整句省略（不出现空括号、不留空行）。
test("A2 无 description：只留第一句，不留空括号与空行", async () => {
  const home = await freshHome();
  await writeAgentJson(home, { schemaVersion: 1, id: "lifeosagent", name: "Life Agent", defaultProjectId: "workspace" });
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.match(parts.customPrompt, /^<lifeos_identity>\n你是 Life Agent（id: lifeosagent；AI Agent）。\n\n/, "第一句后直接换行接 identity 正文（一个空行分隔，不是空句）");
  assert.doesNotMatch(parts.customPrompt, /（）/, "不得出现空括号");
  assert.doesNotMatch(parts.customPrompt, /\n\s*\n\s*\n/, "不得出现连续空行");
  assert.doesNotMatch(parts.customPrompt, /undefined/, "缺字段不得写成 undefined");
});

// A3：kind: "human" → 措辞「用户实体」。
test("A3 kind human：措辞为用户实体", async () => {
  const home = await freshHome();
  await writeAgentJson(home, { schemaVersion: 1, id: "lifeosagent", name: "Life Agent", kind: "human", description: "用户本人" });
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.ok(parts.customPrompt.includes("你是 Life Agent（id: lifeosagent；用户实体）。用户本人"),
    `human 用「用户实体」，实际：${parts.customPrompt.slice(0, 160)}`);
  assert.equal(parts.customPrompt.includes("AI Agent"), false, "human 不得出现 AI Agent 措辞");
});

// A4：preamble 的标签边界不变（基本信息在标签内，不是标签外）。
test("A4 标签边界：以 <lifeos_identity> 开头、以 </lifeos_identity> 结尾", async () => {
  const home = await freshHome();
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.match(parts.customPrompt, /^<lifeos_identity>[\s\S]+<\/lifeos_identity>$/, "整个 preamble 仍在一个 <lifeos_identity> 里");
  assert.match(parts.customPrompt, /^<lifeos_identity>\n你是 Life Agent（id: lifeosagent；AI Agent）。/,
    "基本信息在标签内部（紧跟开标签的第一行）");
});

// A5：identity.md 的正文仍在（抽前 20 字符；防止“加了基本信息、丢了身份正文”）。
test("A5 identity 正文仍在：含 identity.md 的原文片段", async () => {
  const home = await freshHome();
  const identity = (await readFile(identityPath(home), "utf8")).trim();
  const excerpt = identity.slice(0, 20);
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.ok(parts.customPrompt.includes(excerpt), `preamble 含 identity.md 的前 20 字符：${excerpt}`);
});

// A6：只取 name/description/kind —— 权限设置（tools.granted）不得混进 preamble。
test("A6 只取基本字段：含「你是 <name>」，但不含 tools.granted / denied 的内容", async () => {
  const home = await freshHome();
  await writeAgentJson(home, {
    schemaVersion: 1,
    id: "lifeosagent",
    name: "Life Agent",
    description: "Life OS 的默认 Agent",
    tools: { granted: ["no-such-granted-marker"], denied: ["no-such-denied-marker"] },
  });
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.ok(parts.customPrompt.includes("你是 Life Agent"), "含「你是 <name>」");
  assert.doesNotMatch(parts.customPrompt, /no-such-granted-marker|no-such-denied-marker|"granted"|"denied"/,
    "权限设置不得进 preamble");
});

// A7（边界 1）：agent.json 不存在 → 该行整段跳过 + warn，不阻断装配（identity 仍在）。
test("A7 agent.json 缺失：跳过该行、identity 仍在、记一条 warn", async () => {
  const home = await freshHome();
  await rm(agentJsonPath(home));
  const parts = await buildPromptParts("lifeosagent", "workspace");
  assert.doesNotMatch(parts.customPrompt, /你是 /, "没有基本信息一行");
  assert.match(parts.customPrompt, /^<lifeos_identity>\n# Life Agent/, "identity.md 仍在 preamble 里（不阻断装配）");
  await flushLogs();
  const date = new Date();
  const stamp = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const logText = await readFile(join(logsDir(), `backend-${stamp}.jsonl`), "utf8");
  assert.match(logText, /"level":"warn".*agent\.json 缺失/, "缺失要留一条 warn（错误可见，不静默）");
});
