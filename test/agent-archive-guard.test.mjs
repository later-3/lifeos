// 归档护栏与 agent.json 旧字段（Task 0002 · P1 · T1/T1b/T4）。
//
// 不变量：非归档的 Agent 里恒有出厂 Agent——理由不是"它是第一个"，而是"唯一能分配工具权限的是它"
// （02-design「抽象定义」）。T1b 是兜底检查（last_agent）的活体：健康安装里不可达，
// 但被旧版本误归档过的家目录仍可能只剩普通 Agent。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { archiveAgent, readAgent, writeAgent } from "../src/agents.ts";
import { clearRunning, markRunning } from "../src/session-runtime.ts";

async function freshHome() {
  const home = await mkdtemp(join(tmpdir(), "lifeos-archive-guard-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;
  return home;
}

const agentJson = async (home, id) =>
  JSON.parse(await readFile(join(home, "agents", id, "agent.json"), "utf8"));

test("T1 出厂 Agent 不可归档：admin_agent 优先于「运行中」与「最后一个」，且不写盘", async () => {
  const home = await freshHome();

  // 空闲时也是 admin_agent——不是靠"只剩一个"（last_agent）凑巧拦住
  const idle = await archiveAgent("lifeosagent");
  assert.ok("code" in idle, "归档出厂 Agent 必须被拒绝");
  assert.equal(idle.code, "admin_agent");
  assert.equal(idle.status, 400);
  assert.match(idle.message, /超级管理员/);
  assert.match(idle.message, /不能归档/);
  assert.equal("archivedAt" in (await agentJson(home, "lifeosagent")), false, "拒绝时不写 archivedAt");

  // 有会话在跑时同样是 admin_agent（检查先于「运行中」的 409——验收 2）
  markRunning("lifeosagent", { sessionId: "s-running", startedAt: new Date().toISOString() });
  try {
    const running = await archiveAgent("lifeosagent");
    assert.ok("code" in running, "有会话在跑也拒绝");
    assert.equal(running.code, "admin_agent", "检查先于运行中：不是 agent_running");
    assert.equal(running.status, 400, "不是 409");
  } finally {
    clearRunning("lifeosagent", "s-running");
  }
  assert.equal("archivedAt" in (await agentJson(home, "lifeosagent")), false, "运行中的拒绝同样不写盘");
});

test("T1b 兜底：非出厂 Agent 成为唯一未归档时仍拒绝（last_agent）", async () => {
  const home = await freshHome();
  // 模拟被旧版本误归档过的家目录：出厂 Agent 已归档，只剩一个普通 Agent。
  // 健康安装里走不到（出厂 Agent 恒在），所以这条守的是"将来若放开管理员归档"的兜底。
  const lifePath = join(home, "agents", "lifeosagent", "agent.json");
  await writeFile(lifePath, JSON.stringify({ ...(await agentJson(home, "lifeosagent")), archivedAt: new Date().toISOString() }));
  await mkdir(join(home, "agents", "second"), { recursive: true });
  await writeFile(join(home, "agents", "second", "agent.json"), JSON.stringify({ schemaVersion: 1, id: "second", name: "Second" }));

  const result = await archiveAgent("second");
  assert.ok("code" in result, "唯一未归档的普通 Agent 也不能归档");
  assert.equal(result.code, "last_agent");
  assert.equal(result.status, 400);
  assert.equal("archivedAt" in (await agentJson(home, "second")), false, "拒绝时不写 archivedAt");
});

test("T4 旧字段 capabilities / boundProjectIds 读到即剥、写回不带", async () => {
  const home = await freshHome();
  const dir = join(home, "agents", "legacy");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "agent.json");
  const legacy = {
    schemaVersion: 1,
    id: "legacy",
    name: "Legacy",
    capabilities: ["feature-admin", "super-admin"],
    boundProjectIds: ["lifeos"],
  };
  await writeFile(path, JSON.stringify(legacy));

  // 读侧：返回值没有这两个键
  const read = await readAgent("legacy");
  assert.ok(read !== undefined, "夹具：agent.json 必须能被读到");
  assert.equal("capabilities" in read, false, "读出来的对象没有 capabilities");
  assert.equal("boundProjectIds" in read, false, "读出来的对象没有 boundProjectIds");
  // 读到即剥：文件里的旧字段也顺手清掉（一次性、幂等，与 boundProjectIds 同一条路径）
  const onDisk = JSON.parse(await readFile(path, "utf8"));
  assert.equal("capabilities" in onDisk, false, "读到带 capabilities 的文件后，文件里的它也消失");
  assert.equal("boundProjectIds" in onDisk, false);

  // 写侧：即使调用方又带回来，写出的文件也没有
  await writeAgent({ ...read, capabilities: ["feature-admin"], boundProjectIds: ["x"] });
  const afterWrite = JSON.parse(await readFile(path, "utf8"));
  assert.equal("capabilities" in afterWrite, false, "writeAgent 写出的 JSON 不含 capabilities");
  assert.equal("boundProjectIds" in afterWrite, false, "writeAgent 写出的 JSON 不含 boundProjectIds");
});

// 完成标准 8（2026-12-09 补充）：main 的另一次合并把已删的 capabilities 类型声明又带回了
// `AgentDefinition`（全仓无读取方）。行为层的剥离在 T4；这条守类型层，防止下一次合并再带回来。
test("T5 AgentDefinition 不再声明已删的 capabilities 字段", async () => {
  const source = await readFile(new URL("../src/agents.ts", import.meta.url), "utf8");
  const block = source.match(/export type AgentDefinition = \{[\s\S]*?\n\};/);
  assert.ok(block !== null, "夹具：必须能定位 AgentDefinition 类型块");
  assert.doesNotMatch(block[0], /capabilities\s*\??:/, "能力位已删（Task 0072）：类型声明不得再出现");
});
