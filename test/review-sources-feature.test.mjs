// 「检视当前 Task 的改动」在**同号 Task** 下的行为（Task 0001 · 2026-12-09）。
//
// ## 为什么必须有这个文件
//
// 实测（改前）：`curl …/tasks/0001/review-sources` → `404 task_not_found`，
// 而同一个 Task 用完整目录名请求 → 200。architect 有 5 个 `0001`、coder 有 14 组同号，
// 也就是说这个按钮对几乎所有人都是坏的 —— 但当时**没有任何测试会红**：
// 老用例只用唯一编号（`0099-x`）打这条路由，同号那一支从来没被走过。
//
// 三条规则与工具侧（`lifeos_task_enter` / `lifeos_review_state`，Task 0074）逐字同源：
//   给了 featureId → 只在该 feature 里找；
//   没给且同号   → 409 `task_ambiguous` + 候选，**不猜**；
//   唯一命中     → 200（老调用行为不变）。
//
// 夹具用真实家目录（`installHome`）与真实 HTTP 服务（`startOn`），不注入假解析器：
// 注入假函数就只能测到自己的假实现，测不到 `locateTaskDir` 与路由接线。
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { createAgentTools } from "../src/agent-tools.ts";

const AGENT = "lifeosagent";
const PROJECT = "workspace";
const HOME = await mkdtemp(join(tmpdir(), "lifeos-revfeature-"));
await installHome(process.cwd(), HOME);
process.env.LIFEOS_HOME = HOME;

const FEATURES = join(HOME, "agents", AGENT, "projects", PROJECT, "features");

/** 造一条 Task 目录（带 `home/` 工作区，`locateSources` 才有 lifeos 源可回）。 */
async function makeTask(featureId, dirName) {
  const dir = join(FEATURES, featureId, "tasks", dirName);
  await mkdir(join(dir, "home"), { recursive: true });
  await writeFile(
    join(dir, "task.md"),
    `# ${dirName}\n\nID: ${dirName.slice(0, 4)}\n类型：general\n类别：G\n状态：进行中\n目标：${dirName} 的目标\n必需文档：01-background.md\n`,
  );
  return dir;
}

const SAME_A = await makeTask("f-alpha", "0057-甲那条");
const SAME_B = await makeTask("f-beta", "0057-乙那条");
const UNIQUE = await makeTask("f-default", "0061-唯一那条");

const { server, base } = await startOn(HOME);
const get = (taskId, featureId) =>
  fetch(`${base}/api/agents/${AGENT}/projects/${PROJECT}/tasks/${encodeURIComponent(taskId)}/review-sources`
    + (featureId === undefined ? "" : `?featureId=${encodeURIComponent(featureId)}`));

test("H1 裸编号 + 同号 → 409 task_ambiguous 且列出候选（改前是 404「找不到」，用户无从下手）", async () => {
  const response = await get("0057");
  assert.equal(response.status, 409, "同号多条不是「找不到」：状态码必须区分开");
  const body = await response.json();
  assert.equal(body.error.code, "task_ambiguous");
  assert.deepEqual(
    body.candidates.map((entry) => entry.featureId).sort(),
    ["f-alpha", "f-beta"],
    "候选必须带上 featureId（那是下一步唯一可执行的参数）",
  );
  assert.match(body.error.message, /f-alpha/);
  assert.match(body.error.message, /f-beta/);
  assert.match(body.error.message, /featureId/, "文案要写清下一步怎么做");
});

test("H2 带 featureId → 200，且 taskDir 是**这个** feature 下的那条", async () => {
  const a = await get("0057", "f-alpha");
  assert.equal(a.status, 200);
  const bodyA = await a.json();
  assert.equal(bodyA.taskDir, SAME_A);
  const lifeosA = bodyA.items?.find((item) => item.kind === "lifeos");
  assert.equal(lifeosA?.path, join(SAME_A, "home"), "lifeos 源仍是 <taskDir>/home");

  const b = await get("0057", "f-beta");
  const bodyB = await b.json();
  assert.equal(bodyB.taskDir, SAME_B, "两条同号 Task 必须各回各的目录（串了就等于开错面板）");
});

test("H3 唯一编号不带 featureId → 200（老调用行为不变，不许因为加了参数就收紧）", async () => {
  const response = await get("0061");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.taskDir, UNIQUE);
});

test("H4 featureId 指错 → 404：明确找不到，不退化成同号的另一条", async () => {
  const response = await get("0057", "f-nope");
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error.code, "task_not_found");
});

test("H5 完整目录名 → 精确身份，200（即使不传 featureId）", async () => {
  const response = await get("0057-乙那条");
  assert.equal(response.status, 200);
  assert.equal((await response.json()).taskDir, SAME_B);
});

test("H6 完整目录名 + 指错 feature → 404（不能回落到同号的另一条）", async () => {
  const response = await get("0057-甲那条", "f-beta");
  assert.equal(response.status, 404);
});

// ── lifeos_task_list：消歧要的那个字段必须出现在“用来消歧的那个工具”里 ────────

test("H7 lifeos_task_list 每行都带 featureId（否则调用方不知道给 enter 传什么）", async () => {
  const tools = createAgentTools({ agentId: AGENT, projectId: PROJECT });
  const list = tools.find((tool) => tool.name === "lifeos_task_list");
  assert.ok(list, "缺 lifeos_task_list");
  const listed = await list.execute("l1", {});
  const text = listed.content[0].text;

  // 两条同号都必须在，并且各自的 feature 都写在同一行上
  assert.match(text, /^0057 · f-alpha · /m, `同号的 f-alpha 那条没有 featureId：\n${text}`);
  assert.match(text, /^0057 · f-beta · /m, `同号的 f-beta 那条没有 featureId：\n${text}`);
  assert.match(text, /^0061 · f-default · /m, `唯一编号也要带（格式统一，模型不用判断“这次该不该看 feature”）\n${text}`);

  // details 与文本同一份事实（一处在 details、一处在文本 = 迟早漂）
  const features = listed.details.tasks.map((task) => task.featureId);
  for (const featureId of features) assert.match(text, new RegExp(` · ${featureId} · `), `details 里有 ${featureId}，文本里没有`);
});

test.after(() => { server.close(); });
