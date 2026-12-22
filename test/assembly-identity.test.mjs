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
import { mkdtemp, readFile, rm, writeFile, chmod } from "node:fs/promises";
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

/** 读今天的 backend 日志（断言“错误可见”：缺失/读失败都留 warn）。 */
async function backendLog(home) {
  await flushLogs();
  const date = new Date();
  const stamp = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  return readFile(join(logsDir(), `backend-${stamp}.jsonl`), "utf8");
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
  const logText = await backendLog(home);
  assert.match(logText, /"level":"warn".*agent\.json 缺失/, "缺失要留一条 warn（错误可见，不静默）");
});

// A8（reviewer 2026-12-22 验出的真缺陷）：`readAgent` 会在旧字段写回时落盘，写失败会 reject——
// 装配是每轮必经路径，这里 reject = 会话起不来。本用例让“写回失败”真的发生（目录只读）。
test("A8 读 agent.json 抛错（旧字段写回失败）：装配不得 reject，只少该行并记 warn", async () => {
  const home = await freshHome();
  // boundProjectIds 是 LEGACY_AGENT_FIELDS → readAgent 会 writeAgent(clean) 落盘；目录只读 → 写失败。
  await writeAgentJson(home, { schemaVersion: 1, id: "lifeosagent", name: "Life Agent", boundProjectIds: ["workspace"] });
  const agentDir = join(home, "agents", "lifeosagent");
  await chmod(agentDir, 0o555);
  let result;
  try {
    result = await buildPromptParts("lifeosagent", "workspace").then((parts) => ({ parts }), (error) => ({ error }));
  } finally {
    await chmod(agentDir, 0o755);
  }
  assert.equal(result.error, undefined,
    `装配不得因读 agent.json 失败而 reject：${result.error instanceof Error ? result.error.message : ""}`);
  assert.doesNotMatch(result.parts.customPrompt, /你是 /, "写回失败时该行跳过");
  assert.match(result.parts.customPrompt, /^<lifeos_identity>\n# Life Agent/, "identity.md 仍在（不阻断装配）");
  assert.match(await backendLog(home), /"level":"warn".*读 agent\.json 失败/, "失败要留 warn（不是静默吞）");
});
