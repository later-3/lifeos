// 起真实服务（随机端口）测只读接口与错误路径。
import { test } from "node:test";
import { start, startOn } from "./server-harness.mjs";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { installHome } from "../src/home.ts";
import { join, basename } from "node:path";
import assert from "node:assert/strict";
import { createAgent } from "../src/agents.ts";
import { peerConversation } from "../src/peer.ts";
import { rm } from "node:fs/promises";

test("GET /api/agents 列出默认 Agent", async () => {
  const { server, base } = await start();
  try {
    const response = await fetch(`${base}/api/agents`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(body.items.map((item) => item.id), ["lifeosagent"]);
  } finally { server.close(); }
});

test("GET /api/agents/:id 返回定义，未知 id 返回 404 错误结构", async () => {
  const { server, base } = await start();
  try {
    const found = await fetch(`${base}/api/agents/lifeosagent`);
    assert.equal(found.status, 200);
    assert.equal((await found.json()).name, "Life Agent");

    const missing = await fetch(`${base}/api/agents/nobody`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, "agent_not_found");
  } finally { server.close(); }
});

test("GET /api/agents/:id/sessions 返回会话列表", async () => {
  const { server, base } = await start();
  try {
    const response = await fetch(`${base}/api/agents/lifeosagent/sessions`);
    assert.equal(response.status, 200);
    assert.ok(Array.isArray((await response.json()).items));
  } finally { server.close(); }
});

test("POST messages 校验输入", async () => {
  const { server, base } = await start();
  try {
    const response = await fetch(`${base}/api/agents/lifeosagent/sessions/s1/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "" }),
    });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, "invalid_request");
  } finally { server.close(); }
});

test("出厂默认会话随模板预置：列表首条即它，第一条消息是 Agent 打招呼", async () => {
  const { server, base, home } = await start();
  try {
    const list = await (await fetch(`${base}/api/agents/lifeosagent/sessions`)).json();
    assert.equal(list.items.length, 1, "新装家目录应只有出厂默认会话这一条");
    const sid = list.items[0].sessionId;
    assert.equal(list.items[0].isDefault, true, "出厂会话应带默认标记（agent.json defaultSessionId）");
    // 任务 0005：行对象重定义为 SessionRow —— `title` 是 `{raw, display}`（同源派生，不是两份数据），
    // 旧的 `title: string` / `messages: number` / `failure: string` 已被取代。
    assert.equal(list.items[0].title.raw, "welcome to lifeos", "raw = 预置的 session_info.name（唯一一份）");
    assert.equal(list.items[0].title.display, "welcome to lifeos", "display 由同一份 raw 派生");
    // 计数改为分项（pi-web lib/session-stats.ts 同口径）：出厂会话有 1 条 assistant 打招呼。
    assert.deepEqual(list.items[0].counts, { user: 0, assistant: 1, toolResult: 0, system: 0, total: 1 },
      "counts 分项：只数 type===\"message\" 的条目，按 role 归类");
    // 失败态改为 activity 四态：正常结束 → state 不是 failure（前端据此判断红点）
    assert.notEqual(list.items[0].activity.state, "failure", "正常结束的会话不应是失败态");
    assert.equal("failure" in list.items[0].activity, false, "不带 failure 键（不带 ≠ 空值）");

    // 加载即显示：第一条 = assistant 打招呼（不调模型，直接来自预置文件）
    const { messages } = await (await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}`)).json();
    assert.equal(messages[0].role, "assistant");
    assert.match(messages[0].text, /你好，我是 Life Agent/);

    // 文件事实：预置在 workspace/sessions/ 下，首行是 session 头
    const { readdir, readFile } = await import("node:fs/promises");
    const dir = join(home, "agents", "lifeosagent", "projects", "workspace", "sessions");
    const file = (await readdir(dir)).find((name) => name.includes(sid));
    assert.ok(file, "预置会话文件应在 workspace/sessions/ 下");
    const header = JSON.parse((await readFile(join(dir, file), "utf8")).split("\n")[0]);
    assert.equal(header.type, "session");
    assert.equal(header.id, sid);
  } finally { server.close(); }
});

test("手动新建的会话是空白的（开场只属于出厂默认会话）", async () => {
  const { server, base } = await start();
  try {
    const created = await fetch(`${base}/api/agents/lifeosagent/sessions`, { method: "POST" });
    assert.equal(created.status, 200);
    const { sessionId } = await created.json();
    const { messages } = await (await fetch(`${base}/api/agents/lifeosagent/sessions/${sessionId}`)).json();
    assert.deepEqual(messages, []);
    const list = await (await fetch(`${base}/api/agents/lifeosagent/sessions`)).json();
    assert.equal(list.items.find((item) => item.sessionId === sessionId), undefined,
      "没发消息的新会话不进列表（草稿不占列表；默认标记只可能落在出厂会话上，见上一条用例）");
  } finally { server.close(); }
});

test("三层结构：project 列表 = projects/ 目录（id 即目录名，name 取 project.json），按 project 列会话，未知 project 404", async () => {
  const { server, base } = await start();
  try {
    const projects = await (await fetch(`${base}/api/agents/lifeosagent/projects`)).json();
    // 任务 0005 改了名称来源：**`project.json` 的 `name` 优先，`basename(path)` 只兜底**。
    // 旧断言写死 "name = basename(cwd)"，正是被修掉的缺陷：worktree 绑定后项目名会显示成 "worktree"
    // （实测见任务 0005 的 evidence/2026-11-02-09-list-bugs.json）。
    // 现在 `id` 仍然是目录名（URL 用它），`name` 是项目自己的名字。
    assert.equal(projects.items.length, 2, "出厂绑定：默认 workspace + LifeOS 项目");
    assert.deepEqual(projects.items[0], { id: "workspace", name: "workspace", isDefault: true }, "默认项目在前");
    const lifeos = projects.items[1];
    assert.equal(lifeos.id, "lifeos", "id = 目录名（URL 用）");
    assert.equal(lifeos.name, "lifeos", "name 取 project.json 的 name，**不是** checkout 目录名");
    assert.equal(lifeos.path, process.cwd(), "path 为安装时的仓库根");
    assert.equal(lifeos.isDefault, false);

    const sessions = await (await fetch(`${base}/api/agents/lifeosagent/projects/workspace/sessions`)).json();
    assert.ok(sessions.items.length >= 1, "默认工作区下应有出厂会话");

    const missing = await fetch(`${base}/api/agents/lifeosagent/projects/nope/sessions`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, "project_not_found");
  } finally { server.close(); }
});

test("project 列表按目录扫描：新增目录即出现（名称=目录名），文件与隐藏项忽略", async () => {
  const { server, base, home } = await start();
  try {
    const { mkdir, readFile, writeFile } = await import("node:fs/promises");
    const root = join(home, "agents", "lifeosagent", "projects");
    await mkdir(join(root, "demo-project"), { recursive: true });
    await writeFile(join(root, "not-a-project.txt"), "x");
    await mkdir(join(root, ".hidden"), { recursive: true });

    const projects = await (await fetch(`${base}/api/agents/lifeosagent/projects`)).json();
    // 排序 = 默认项目在前，其余按 name.localeCompare（src/projects.ts:116）。
    // 不能硬编码顺序：LifeOS 项目的 name 是 checkout 目录名（任意 worktree 都可能跑测试）。
    assert.equal(projects.items[0].id, "workspace", "默认项目在前");
    const rest = projects.items.slice(1);
    assert.deepEqual(rest.map((item) => item.name), [...rest.map((item) => item.name)].sort((a, b) => a.localeCompare(b)), "其余按名字排序");
    assert.ok(rest.some((item) => item.id === "demo-project"), "新增目录即出现");
    assert.equal(projects.items[0].name, "workspace", "内置项目显示目录名，不用「工作区」这类展示名");
    const demo = projects.items.find((item) => item.id === "demo-project");
    assert.equal(demo?.name, "demo-project", "显示名必须等于目录名");
    assert.equal(demo?.path, join(root, "demo-project"), "未注册的私有目录也能用，path=该目录");

    // 目录即项目：可以直接在里面建会话（不要求先注册）
    const created = await fetch(`${base}/api/agents/lifeosagent/projects/demo-project/sessions`, { method: "POST" });
    assert.equal(created.status, 200, "私有目录应可直接建会话");
    const { sessionId } = await created.json();
    // Pi 1.8+ 起**延迟落盘**：建会话（还没发消息）不会创建 sessions/ 目录，首条消息写入时才建
    // （SessionManager 构造函数：目录在第一次写会话文件时才创建）。所以这里断言的是"没有半成品文件、
    // 目录缺失不算错"，落点契约由 `test/pi-api-surface.test.mjs` 锁住（create/open 传 dir → 文件在该 dir）。
    const sessionsDir = join(home, "agents", "lifeosagent", "projects", "demo-project", "sessions");
    const listing = await readdir(sessionsDir).catch(() => []);
    assert.deepEqual(listing.filter((name) => name.includes(sessionId)), [], "草稿不落盘：目录里还不该有它的文件");
    const listed = await fetch(`${base}/api/agents/lifeosagent/projects/demo-project/sessions`);
    assert.equal(listed.status, 200, "该项目的会话列表仍可读（目录缺失/为空都不算错）");
  } finally { server.close(); }
});

test("移除项目 = 从列表消失，目录与会话保留；重新注册后再次出现", async () => {
  const { server, base, home } = await start();
  try {
    const { mkdir, readFile, readdir, writeFile } = await import("node:fs/promises");
    const root = join(home, "agents", "lifeosagent", "projects");
    const dir = join(root, "left-behind");
    await mkdir(join(dir, "sessions"), { recursive: true });
    await writeFile(join(dir, "sessions", "2026-10-18T00:00:00.000Z_x.jsonl"), "");

    const removed = await fetch(`${base}/api/agents/lifeosagent/projects/left-behind`, { method: "DELETE" });
    assert.equal(removed.status, 200);
    const listed = await (await fetch(`${base}/api/agents/lifeosagent/projects`)).json();
    assert.ok(!listed.items.some((item) => item.id === "left-behind"), "移除后不应出现在列表");
    assert.equal((await readdir(join(dir, "sessions"))).length, 1, "会话数据必须保留");

    const agent = JSON.parse(await readFile(join(home, "agents", "lifeosagent", "agent.json"), "utf8"));
    assert.deepEqual(agent.hiddenProjectIds, ["left-behind"], "移除写入 hiddenProjectIds");

    // 重新注册同一路径（即便指向自身目录）→ 从 hidden 摘除 → 再次出现
    const again = await fetch(`${base}/api/agents/lifeosagent/projects`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: dir }),
    });
    assert.equal(again.status, 201);
    const after = await (await fetch(`${base}/api/agents/lifeosagent/projects`)).json();
    assert.ok(after.items.some((item) => item.path === dir), "重新注册后应再次出现在列表");
  } finally { server.close(); }
});

test("消息块：thinking / toolCall / toolResult 按 Pi 真实结构返回", async () => {
  const { server, base, home } = await start();
  try {
    const { writeFile } = await import("node:fs/promises");
    const sid = "11111111-2222-4333-8444-555555555555";
    const dir = join(home, "agents", "lifeosagent", "projects", "workspace", "sessions");
    const entries = [
      { type: "session", version: 3, id: sid, timestamp: "2026-10-17T01:00:00.000Z", cwd: "" },
      { type: "message", id: "m1", parentId: sid, timestamp: "2026-10-17T01:00:00.001Z", message: { role: "user", content: "查".repeat(60) } },
      // 一条 assistant 里两个工具调用：结果必须按 toolCallId 各归各位（曾经的 bug：ls 的结果挂到 bash 上）
      { type: "message", id: "m2", parentId: "m1", timestamp: "2026-10-17T01:00:00.002Z", message: { role: "assistant", content: [
        { type: "thinking", thinking: "先看目录" },
        { type: "toolCall", id: "c1", name: "ls", arguments: { path: "." } },
        { type: "toolCall", id: "c2", name: "bash", arguments: { command: "pwd" } } ] } },
      { type: "message", id: "m3", parentId: "m2", timestamp: "2026-10-17T01:00:00.003Z", message: { role: "toolResult", toolCallId: "c1", toolName: "ls", content: [{ type: "text", text: "a.ts" }], isError: false, timestamp: 0 } },
      { type: "message", id: "m3b", parentId: "m3", timestamp: "2026-10-17T01:00:00.0035Z", message: { role: "toolResult", toolCallId: "c2", toolName: "bash", content: [{ type: "text", text: "/tmp/demo" }], isError: false, timestamp: 0 } },
      { type: "message", id: "m4", parentId: "m3b", timestamp: "2026-10-17T01:00:00.004Z", message: { role: "assistant", content: [{ type: "text", text: "有一个文件" }] } },
    ];
    await writeFile(join(dir, `2026-10-17T01-00-00-000Z_${sid}.jsonl`), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const { messages } = await (await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}`)).json();
    assert.deepEqual(messages.map((m) => m.role), ["user", "assistant", "assistant"]);
    const blocks = messages[1].blocks;
    assert.deepEqual(blocks.map((b) => b.type), ["thinking", "toolCall", "toolCall"]);
    assert.equal(blocks[1].name, "ls");
    assert.equal(blocks[1].result, "a.ts", "ls 的结果必须挂回 ls（不能落到同条消息的另一个调用上）");
    assert.equal(blocks[2].name, "bash");
    assert.equal(blocks[2].result, "/tmp/demo", "bash 的结果挂回 bash");
    assert.equal(blocks[1].isError, false);
    assert.equal(messages[2].text, "有一个文件");
    const list = await (await fetch(`${base}/api/agents/lifeosagent/projects/workspace/sessions`)).json();
    // 任务 0005：`raw` 保留全文（上限 TITLE_MAX_CHARS=60），`display` 是显示形态（≤50，并去掉引导语）。
    const titled = list.items.find((item) => item.sessionId === sid);
    assert.equal(titled.title.raw.length, 60, "raw 是落盘原话（上限 60）");
    assert.ok(titled.title.display.length <= 50, "display 是显示形态（≤50）");
  } finally { server.close(); }
});

test("重命名会话：列表标题优先 session_info 展示名", async () => {
  const { server, base } = await start();
  try {
    const list = await (await fetch(`${base}/api/agents/lifeosagent/sessions`)).json();
    const sid = list.items[0].sessionId;
    const renamed = await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "我的默认会话" }),
    });
    assert.equal(renamed.status, 200);
    const after = await (await fetch(`${base}/api/agents/lifeosagent/sessions`)).json();
    assert.equal(after.items.find((item) => item.sessionId === sid).title.raw, "我的默认会话", "重命名写的是 session_info.name = title.raw");
    const bad = await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "  " }),
    });
    assert.equal(bad.status, 400);
  } finally { server.close(); }
});

test("删除会话：从列表消失，重复删除 404", async () => {
  const { server, base } = await start();
  try {
    const created = await (await fetch(`${base}/api/agents/lifeosagent/sessions`, { method: "POST" })).json();
    const first = await fetch(`${base}/api/agents/lifeosagent/sessions/${created.sessionId}`, { method: "DELETE" });
    assert.equal(first.status, 200);
    const list = await (await fetch(`${base}/api/agents/lifeosagent/sessions`)).json();
    assert.equal(list.items.some((item) => item.sessionId === created.sessionId), false);
    const again = await fetch(`${base}/api/agents/lifeosagent/sessions/${created.sessionId}`, { method: "DELETE" });
    assert.equal(again.status, 404);
    assert.equal((await again.json()).error.code, "session_not_found");
  } finally { server.close(); }
});

test("项目：打开目录（同 path 幂等、pid 为 ASCII 可读名）、manifest 在 Agent 私有层、移除保留数据、默认不可移除", async () => {
  const { server, base, home } = await start();
  const { mkdtemp, readFile, access, readdir: rd, stat } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  try {
    const ext = await mkdtemp(join(tmpdir(), "lifeos-proj-"));
    const privateRoot = join(home, "agents", "lifeosagent", "projects");

    // 打开目录（= 添加项目）
    const first = await fetch(`${base}/api/agents/lifeosagent/projects`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: ext }),
    });
    assert.equal(first.status, 201);
    const { project } = await first.json();
    // id 必须是 **URL 安全 ASCII**（Task 0015 · T11）：pid 进 URL，前端不做 encodeURIComponent。
    // 目录名是 `lifeos-proj-xxxxxx`（临时目录），所以 id 就是它本身（ASCII 可直接用）。
    // 目录名可能含大写（mkdtemp 的随机后缀），id 会规范成小写——这是有意的（URL 安全且幂等）。
    assert.equal(project.id, ext.slice(ext.lastIndexOf("/") + 1).toLowerCase(), "ASCII 目录名 → 小写后作 id（可读、URL 安全）");
    assert.match(project.id, /^[a-z0-9][a-z0-9-]{0,63}$/, "pid 必须是 URL 安全 ASCII");
    assert.equal(project.path, ext);
    assert.equal(project.name, ext.slice(ext.lastIndexOf("/") + 1));

    // 幂等：同 path 再打开 → 同 pid、列表不重复
    const again = await fetch(`${base}/api/agents/lifeosagent/projects`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: ext }),
    });
    assert.equal(again.status, 200);
    assert.equal((await again.json()).project.id, project.id, "同 path 复用同一 pid");
    let list = await (await fetch(`${base}/api/agents/lifeosagent/projects`)).json();
    assert.deepEqual(list.items.map((i) => i.id).filter((id) => id !== "lifeos"), ["workspace", project.id], "workspace 默认在前");
    assert.equal(list.items[1].isDefault, false);

    // manifest 落在 Agent 私有层：目录 0700、文件 0600；顶层不再有共用层；不写用户目录
    const manifestPath = join(home, "projects", project.id, "project.json");   // 身份在共享层（协议 §5.3）
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    assert.equal(manifest.path, ext);
    assert.equal((await stat(join(privateRoot, project.id))).mode & 0o777, 0o700, "项目目录必须 0700");
    assert.equal((await stat(manifestPath)).mode & 0o777, 0o600, "manifest 必须 0600");
    await access(join(privateRoot, project.id, "project.json")).then(() => assert.fail("绑定目录不写 project.json")).catch(() => {});
    await access(join(home, "projects")).then(() => assert.fail("顶层共用层不应存在")).catch(() => {});
    assert.equal((await rd(ext)).includes(".lifeos"), false, "不污染用户目录");

    // agent.json 不再有旧字段（boundProjectIds 是死字段，已删）
    const agent = JSON.parse(await readFile(join(home, "agents", "lifeosagent", "agent.json"), "utf8"));
    assert.equal("boundProjectIds" in agent, false, "boundProjectIds 必须已删除");

    // 非法 path
    const missing = await fetch(`${base}/api/agents/lifeosagent/projects`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: join(ext, "nope") }),
    });
    assert.equal(missing.status, 404);

    // 从列表移除：只写 hidden；目录/manifest/会话/记录全留；workspace 不可移除；重复移除 404
    const del = await fetch(`${base}/api/agents/lifeosagent/projects/${project.id}`, { method: "DELETE" });
    assert.equal(del.status, 200);
    list = await (await fetch(`${base}/api/agents/lifeosagent/projects`)).json();
    assert.deepEqual(list.items.map((i) => i.id).filter((id) => id !== "lifeos"), ["workspace"]);
    await access(manifestPath).catch(() => assert.fail("移除后 manifest 应保留"));
    const delAgain = await fetch(`${base}/api/agents/lifeosagent/projects/${project.id}`, { method: "DELETE" });
    assert.equal(delAgain.status, 404);
    const delDefault = await fetch(`${base}/api/agents/lifeosagent/projects/workspace`, { method: "DELETE" });
    assert.equal(delDefault.status, 400);
    assert.equal((await delDefault.json()).error.code, "cannot_unbind_default");

    // 再次打开同 path → 重新出现（hidden 摘除）
    const reopen = await fetch(`${base}/api/agents/lifeosagent/projects`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: ext }),
    });
    assert.equal(reopen.status, 200);
    list = await (await fetch(`${base}/api/agents/lifeosagent/projects`)).json();
    assert.deepEqual(list.items.map((i) => i.id).filter((id) => id !== "lifeos"), ["workspace", project.id], "重新打开后回到列表");
  } finally { server.close(); }
});

test("会话 cwd 由所属项目决定（外部项目=manifest.path，workspace=家目录），与后端启动目录无关", async () => {
  const { server, base, home } = await start();
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  try {
    const { cwdOfSession } = await import("../src/server.ts");
    const ext = await mkdtemp(join(tmpdir(), "lifeos-cwd-"));

    // 外部项目：打开目录 → 建会话 → 该会话的 cwd 必须是项目 path（不是 process.cwd()）
    const opened = await (await fetch(`${base}/api/agents/lifeosagent/projects`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: ext }),
    })).json();
    const created = await (await fetch(`${base}/api/agents/lifeosagent/projects/${opened.project.id}/sessions`, { method: "POST" })).json();
    const agent = { id: "lifeosagent", name: "Life Agent" };
    assert.equal(await cwdOfSession(agent, created.sessionId), ext, "外部项目会话 cwd = 项目 path");
    assert.notEqual(await cwdOfSession(agent, created.sessionId), process.cwd(), "不能等于后端启动目录");

    // 模拟"重启后恢复"：手写一份已落盘的会话文件（内存里没有）→ cwd 仍必须来自项目 manifest
    const { mkdir, writeFile } = await import("node:fs/promises");
    const sessionsDir = join(home, "agents", "lifeosagent", "projects", opened.project.id, "sessions");
    await mkdir(sessionsDir, { recursive: true });
    const sid = "01a14f80-0000-7000-8000-000000000001";
    await writeFile(join(sessionsDir, `2026-10-18T00-00-00-000Z_${sid}.jsonl`),
      JSON.stringify({ type: "session", version: 3, id: sid, timestamp: "2026-10-18T00:00:00.000Z", cwd: "" }) + "\n");
    assert.equal(await cwdOfSession(agent, sid), ext, "已落盘会话恢复时 cwd 来自项目 path（不看后端启动目录）");

    // workspace：cwd = 家目录
    const w = await (await fetch(`${base}/api/agents/lifeosagent/projects/workspace/sessions`, { method: "POST" })).json();
    assert.equal(await cwdOfSession(agent, w.sessionId), home, "workspace 会话 cwd = 家目录");
  } finally { server.close(); }
});

test("会话切换 Task：只更新 activeTaskId 与下一轮装配，校验项目内任务", async () => {
  const { server, base, home } = await start();
  try {
    const created = await (await fetch(`${base}/api/agents/lifeosagent/projects/workspace/sessions`, { method: "POST" })).json();
    const sid = created.sessionId;
    const before = await (await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}`)).json();
    assert.ok(before.meta.activeTaskId, "新会话应有默认 Task");

    const { createTask } = await import("../src/tasks.ts");
    const task = await createTask({ agentId: "lifeosagent", projectId: "workspace" }, {
      title: "switch-probe", type: "general", category: "G",
    });
    assert.ok(!("code" in task));
    const list = await (await fetch(`${base}/api/agents/lifeosagent/projects/workspace/tasks`)).json();
    assert.ok(list.items.some((item) => item.id === task.task.id), "任务列表接口应返回当前项目任务");

    // 切换只存在于对话里（Agent 工具 lifeos_task_enter）；没有独立的 HTTP 切换端点。
    const { setSessionTask } = await import("../src/agent-host.ts");
    assert.equal((await setSessionTask("lifeosagent", sid, task.task.id)).ok, true);
    const after = await (await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}`)).json();
    assert.equal(after.meta.activeTaskId, task.task.id, "切换后 meta 立即反映 activeTaskId");

    const missing = await setSessionTask("lifeosagent", sid, "9999");
    assert.deepEqual(missing, { ok: false, reason: "task_not_found" }, "不在本项目里的 Task 必须被拒");

    // 下一轮装配直接读新 Task（这里不真跑模型，直接验证装配函数）
    const { buildPromptParts } = await import("../src/assembly.ts");
    const parts = await buildPromptParts("lifeosagent", "workspace", task.task.id);
    assert.match(parts.harnessSection, /当前 Task · 000[0-9]-switch-probe\/task\.md/);
    assert.match(parts.harnessSection, /switch-probe/);
    await import("node:fs/promises").then(({ access }) => access(join(home, "agents", "lifeosagent", "projects", "workspace", "features", "f-default", "tasks", task.task.dirName, "task.md")));
  } finally { server.close(); }
});

test("顶层 projects 是共享层：不会被迁移进某个 Agent，也不删除共享身份", async () => {
  const { server, base, home } = await start();
  const { mkdir, writeFile, readFile, access } = await import("node:fs/promises");
  try {
    // 全局共享项目：不属于任何 Agent，列表里不应被“搬走”
    await mkdir(join(home, "projects", "legacy"), { recursive: true });
    await writeFile(join(home, "projects", "legacy", "project.json"), JSON.stringify({ schemaVersion: 1, id: "legacy", name: "legacy", path: "/tmp/legacy-proj" }) + "\n");

    const list = await (await fetch(`${base}/api/agents/lifeosagent/projects`)).json();
    assert.equal(list.items.some((entry) => entry.path === "/tmp/legacy-proj"), false, "全局项目不会自动变成某个 Agent 的绑定");
    await access(join(home, "projects", "legacy", "project.json"));
    assert.equal(JSON.parse(await readFile(join(home, "projects", "legacy", "project.json"), "utf8")).path, "/tmp/legacy-proj");
  } finally { server.close(); }
});

test("按 project 建会话：落对目录、cwd 正确（workspace=家目录，外部=项目路径）", async () => {
  const { server, base, home } = await start();
  const { mkdtemp } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  try {
    // workspace：cwd = 家目录
    const w = await fetch(`${base}/api/agents/lifeosagent/projects/workspace/sessions`, { method: "POST" });
    assert.equal(w.status, 200);
    const wSid = (await w.json()).sessionId;
    const wList = await (await fetch(`${base}/api/agents/lifeosagent/projects/workspace/sessions`)).json();
    assert.equal(wList.items.some((i) => i.sessionId === wSid), false, "没发消息的新会话不进列表（草稿不占列表；发出首条消息后才出现）");
    const { getSession } = await import("../src/agent-host.ts");
    const wState = await getSession("lifeosagent", wSid, home);
    assert.ok(wState, "内存态应可取回");
    assert.ok(wState.session.sessionFile?.startsWith(join(home, "agents", "lifeosagent", "projects", "workspace", "sessions")), "落点=workspace/sessions");
    assert.equal(wState.session.sessionManager.getCwd(), home, "workspace 会话 cwd = 家目录");

    // 外部项目：注册后建会话 → 落 projects/<pid>/sessions、cwd=项目路径
    const ext = await mkdtemp(join(tmpdir(), "lifeos-cwd-"));
    const reg = await fetch(`${base}/api/agents/lifeosagent/projects`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: ext }),
    });
    const pid = (await reg.json()).project.id;
    const e = await fetch(`${base}/api/agents/lifeosagent/projects/${pid}/sessions`, { method: "POST" });
    assert.equal(e.status, 200);
    const eSid = (await e.json()).sessionId;
    const eState = await getSession("lifeosagent", eSid, home);
    assert.ok(eState, "外部会话内存态应可取回");
    assert.ok(eState.session.sessionFile?.startsWith(join(home, "agents", "lifeosagent", "projects", pid, "sessions")), "落点=外部项目私有 sessions/");
    assert.equal(eState.session.sessionManager.getCwd(), ext, "外部会话 cwd = 项目路径");

    // 未绑定/未知 project → 404
    const stranger = await fetch(`${base}/api/agents/lifeosagent/projects/11111111-2222-4733-8444-555555555555/sessions`, { method: "POST" });
    assert.equal(stranger.status, 404);

    // 列表：会话还没发过消息 = 草稿，不列（用户拍板 2026-10-29）；列表与内存态是两件事
    const list = await (await fetch(`${base}/api/agents/lifeosagent/projects/${pid}/sessions`)).json();
    assert.equal(list.items.length, 0);
  } finally { server.close(); }
});

test("模型解析：返回 provider/模型清单，响应绝不含 apiKey", async () => {
  const { server, base, home } = await start();
  const { mkdir: mk, writeFile: wf } = await import("node:fs/promises");
  try {
    await mk(join(home, "config"), { recursive: true });
    await wf(join(home, "config", "models.json"), JSON.stringify({
      providers: { p1: { baseUrl: "https://x.example/v1", apiKey: "SECRET-XYZ-123", models: [{ id: "m1", name: "Model One" }, { id: "m2", name: "Model Two" }] } },
    }));
    await wf(join(home, "config", "settings.json"), JSON.stringify({ defaultProvider: "p1" }));
    const response = await fetch(`${base}/api/models-config`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.providers.length, 1);
    assert.equal(body.providers[0].id, "p1");
    assert.deepEqual(body.providers[0].models.map((m) => m.id), ["m1", "m2"]);
    assert.equal(body.settings.defaultProvider, "p1");
    const raw = JSON.stringify(body);
    assert.equal(raw.includes("SECRET-XYZ-123"), false, "apiKey 绝不能出现在响应里");
    assert.equal(/apiKey/i.test(raw), false, "连字段名都不应出现");
  } finally { server.close(); }
});

test("基础信息与身份：PUT 改名生效、identity 读写往返、非法改名拒绝", async () => {
  const { server, base } = await start();
  try {
    const renamed = await fetch(`${base}/api/agents/lifeosagent`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Life Agent Pro", description: "测试描述" }),
    });
    assert.equal(renamed.status, 200);
    assert.equal((await renamed.json()).name, "Life Agent Pro");
    assert.equal((await (await fetch(`${base}/api/agents/lifeosagent`)).json()).name, "Life Agent Pro");

    const putId = await fetch(`${base}/api/agents/lifeosagent/identity`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "# 我是 Life Agent Pro\n负责打招呼。" }),
    });
    assert.equal(putId.status, 200);
    const got = await (await fetch(`${base}/api/agents/lifeosagent/identity`)).json();
    assert.match(got.text, /我是 Life Agent Pro/);

    const bad = await fetch(`${base}/api/agents/lifeosagent`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "  " }),
    });
    assert.equal(bad.status, 400);
  } finally { server.close(); }
});

test("Agent 个人模型配置：保存到 workspace/config.json 并可回读（模型必须来自清单）", async () => {
  const { server, base, home } = await start();
  const { mkdir, readFile, stat } = await import("node:fs/promises");
  try {
    // 默认模型只能从清单里选：给测试家一份清单，否则保存会被"清单里没有"拒绝
    await mkdir(join(home, "config"), { recursive: true });
    await (await import("node:fs/promises")).writeFile(join(home, "config", "models.json"), JSON.stringify({
      providers: { command: { api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "k", models: [{ id: "z-ai/glm-5.3-flash" }] } },
    }) + "\n");

    // 没有个人配置时，GET 也要给出“有效默认”（清单第一项），供新 Agent/无会话头部显示
    const beforeSave = await (await fetch(`${base}/api/agents/lifeosagent/config`)).json();
    assert.equal(beforeSave.config, null, "还没保存个人配置");
    assert.equal(beforeSave.effective?.defaultProvider, "command", "有效默认来自模型清单第一项");
    assert.equal(beforeSave.effective?.defaultModel, "z-ai/glm-5.3-flash");
    assert.equal(beforeSave.source, "catalog");

    const saved = await fetch(`${base}/api/agents/lifeosagent/config`, {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ defaultProvider: "command", defaultModel: "z-ai/glm-5.3-flash", defaultThinkingLevel: "high" }),
    });
    assert.equal(saved.status, 200);
    const file = JSON.parse(await readFile(join(home, "agents", "lifeosagent", "projects", "workspace", "config.json"), "utf8"));
    assert.equal(file.defaultProvider, "command");
    assert.equal(file.defaultThinkingLevel, "high");
    const loaded = await (await fetch(`${base}/api/agents/lifeosagent/config`)).json();
    assert.equal(loaded.config.defaultModel, "z-ai/glm-5.3-flash");
    assert.equal(loaded.effective?.defaultProvider, "command", "保存后有效默认 = 个人配置");
    assert.equal(loaded.source, "agent");

    const bad = await fetch(`${base}/api/agents/lifeosagent/config`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ defaultProvider: "", defaultModel: "x" }),
    });
    assert.equal(bad.status, 400);
    assert.equal((await (await fetch(`${base}/api/agents/lifeosagent/config`)).json()).config.defaultProvider, "command", "非法保存不得破坏已有配置");

    // 清单里没有的模型：拒绝（否则会写进配置、新建会话静默回落）
    const missing = await fetch(`${base}/api/agents/lifeosagent/config`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ defaultProvider: "command", defaultModel: "nope" }),
    });
    assert.equal(missing.status, 400);
    assert.equal((await missing.json()).error.code, "model_not_found");
    assert.equal((await (await fetch(`${base}/api/agents/lifeosagent/config`)).json()).config.defaultModel, "z-ai/glm-5.3-flash");

    // 保存只应落在 projects/workspace/ 下：不许再顺手建一个空的 agents/<id>/workspace/
    await assert.rejects(stat(join(home, "agents", "lifeosagent", "workspace")), "不应创建 agents/<id>/workspace/");
  } finally { server.close(); }
});

test("头像：上传 PNG→GET 返回图片→reset 回自动；非法格式拒绝", async () => {
  const { server, base } = await start();
  try {
    const png1x1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    const up = await fetch(`${base}/api/agents/lifeosagent/avatar`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ data: png1x1.toString("base64") }),
    });
    assert.equal(up.status, 200);
    const { avatar } = await up.json();
    assert.equal(avatar.kind, "image");
    const get = await fetch(`${base}/api/agents/lifeosagent/avatar`);
    assert.equal(get.status, 200);
    assert.equal(get.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await get.arrayBuffer()), png1x1);
    /*
     * 头像可长缓存（Task 0016 · 剩余项 #13）：前端请求带 `?v=<revision>`，同一个 URL 的
     * 字节永不改变，所以 `immutable` 是安全的。实测动因：首屏 14 个头像各一次 GET，
     * 切回列表还要重取。
     *
     * 这条断言同时锁住"别修过头"：头像必须**带版本号**才配长缓存 —— 前端
     * `agent-avatar.tsx:30` / `user-avatar.tsx:26` 两处都拼了 `?v=`。
     */
    assert.match(get.headers.get("cache-control") ?? "", /immutable/, "头像该给 immutable（URL 带 revision）");
    assert.match(get.headers.get("cache-control") ?? "", /max-age=31536000/);
    // 列表带 avatar 字段
    const agent = await (await fetch(`${base}/api/agents/lifeosagent`)).json();
    assert.equal(agent.avatar.kind, "image");
    // 非法格式
    const bad = await fetch(`${base}/api/agents/lifeosagent/avatar`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ data: Buffer.from("not-an-image").toString("base64") }),
    });
    assert.equal(bad.status, 400);
    // reset → 回自动（无图片头像 404）
    const reset = await fetch(`${base}/api/agents/lifeosagent/avatar`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reset: true }),
    });
    assert.equal(reset.status, 200);
    assert.equal((await fetch(`${base}/api/agents/lifeosagent/avatar`)).status, 404);
  } finally { server.close(); }
});

test("会话历史条目：与 JSONL 逐条一致（不投影）、分页正确、labels/leafId 属实", async () => {
  const { server, base, home } = await start();
  try {
    const { writeFile } = await import("node:fs/promises");
    const sid = "22222222-3333-4777-8888-999999999999";
    const dir = join(home, "agents", "lifeosagent", "projects", "workspace", "sessions");
    const entries = [
      { type: "session", version: 3, id: sid, timestamp: "2026-10-18T00:00:00.000Z", cwd: "" },
      { type: "model_change", id: "m1", parentId: sid, timestamp: "2026-10-18T00:00:01.000Z", provider: "p", modelId: "mid" },
      { type: "message", id: "m2", parentId: "m1", timestamp: "2026-10-18T00:00:02.000Z", message: { role: "user", content: "hi" } },
      { type: "label", id: "m3", parentId: "m2", timestamp: "2026-10-18T00:00:03.000Z", targetId: "m2", label: "入口" },
      { type: "message", id: "m4", parentId: "m3", timestamp: "2026-10-18T00:00:04.000Z", message: { role: "assistant", content: [{ type: "text", text: "yo" }] } },
    ];
    await writeFile(join(dir, `2026-10-18T00-00-00-000Z_${sid}.jsonl`), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");

    const all = await (await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}/entries`)).json();
    assert.equal(all.total, 4, "total 不含 session 头");
    assert.equal(all.header.id, sid);
    assert.deepEqual(all.entries, entries.slice(1), "条目与文件逐条一致（不投影、不改写）");
    assert.equal(all.labels.m2, "入口");
    assert.equal(all.leafId, "m4");
    assert.equal(all.hasMore, false);

    const page = await (await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}/entries?offset=1&limit=2`)).json();
    assert.deepEqual(page.entries.map((e) => e.id), ["m2", "m3"]);
    assert.equal(page.hasMore, true);

    const missing = await fetch(`${base}/api/agents/lifeosagent/sessions/nope/entries`);
    assert.equal(missing.status, 404);
  } finally { server.close(); }
});


test("Agent 生命周期：创建（slug id/骨架/无预置会话）与归档（列表过滤、详情 404、数据保留、护栏）", async () => {
  const { server, base, home } = await start();
  const { readFile, access } = await import("node:fs/promises");
  try {
    // 创建：英文名 → slug id
    const created = await fetch(`${base}/api/agents`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Code Reviewer", description: "评审助手" }),
    });
    assert.equal(created.status, 201);
    const { agent: first } = await created.json();
    assert.equal(first.id, "code-reviewer", "id 由 name 自动生成");
    const record = JSON.parse(await readFile(join(home, "agents", "code-reviewer", "agent.json"), "utf8"));
    assert.equal(record.defaultProjectId, "workspace");
    assert.equal(record.description, "评审助手");
    assert.equal("defaultSessionId" in record, false, "新 Agent 不写预置会话（只随出厂模板）");
    await access(join(home, "agents", "code-reviewer", "identity.md"));
    await access(join(home, "agents", "code-reviewer", "projects", "workspace", "features", "f-default", "tasks", "0001-default", "daily"));

    // 同名再建 → 200 + 同一个 id（幂等，不产生第二个实体）；缺 name → 400
    const sameAgain = await fetch(`${base}/api/agents`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Code Reviewer" }),
    });
    assert.equal(sameAgain.status, 200, "已存在时返回 200（与项目注册一致）");
    assert.equal((await sameAgain.json()).agent.id, first.id, "同名幂等：同一个 id");

    // 中文名 → **明确 400 要求英文名**（Task 0015 · T10：不再静默生成 agent-xxxx）
    const zh = await fetch(`${base}/api/agents`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "评审助手" }),
    });
    assert.equal(zh.status, 400, "中文名必须明确拒绝，而不是产出看不懂的随机 id");
    assert.equal((await zh.json()).error.code, "needs_ascii_name", "错误码要说清是名字不可转，不是服务器出错");
    // 英文名照常
    const en = await fetch(`${base}/api/agents`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Review Helper" }),
    });
    assert.equal(en.status, 201);
    const second = (await en.json()).agent;
    assert.equal(second.id, "review-helper");
    assert.equal((await fetch(`${base}/api/agents`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status, 400);

    // 列表 = 三个（workspace 内置 + 两个新建），全部非归档
    const ids = (await (await fetch(`${base}/api/agents`)).json()).items.map((item) => item.id);
    assert.deepEqual([...ids].sort(), ["lifeosagent", "code-reviewer", second.id].sort());

    // 出厂 Agent（超级管理员）不可归档：其他 Agent 还活着也拒绝——不是靠 last_agent 凑巧拦住（Task 0002）
    const guarded = await fetch(`${base}/api/agents/lifeosagent`, { method: "DELETE" });
    assert.equal(guarded.status, 400);
    assert.equal((await guarded.json()).error.code, "admin_agent", "唯一能分配工具权限的 Agent 不能归档");

    // 归档：列表消失、详情 404、数据全留
    const del = await fetch(`${base}/api/agents/code-reviewer`, { method: "DELETE" });
    assert.equal(del.status, 200);
    assert.equal((await (await fetch(`${base}/api/agents`)).json()).items.some((item) => item.id === "code-reviewer"), false, "列表不再出现");
    assert.equal((await fetch(`${base}/api/agents/code-reviewer`)).status, 404, "详情也 404（URL 恢复自然回落）");
    const archived = JSON.parse(await readFile(join(home, "agents", "code-reviewer", "agent.json"), "utf8"));
    assert.ok(typeof archived.archivedAt === "string", "归档 = 写 archivedAt（可恢复）");
    await access(join(home, "agents", "code-reviewer", "identity.md"));           // identity 保留
    await access(join(home, "agents", "code-reviewer", "projects", "workspace", "features", "f-default", "tasks", "0001-default", "daily"));   // 记录目录保留

    // 重复归档 404；不存在 404
    assert.equal((await fetch(`${base}/api/agents/code-reviewer`, { method: "DELETE" })).status, 404);
    assert.equal((await fetch(`${base}/api/agents/no-such-agent`, { method: "DELETE" })).status, 404);

    // 归档到只剩 1 个：出厂 Agent 恒在 → 这里仍走 admin_agent（检查先于 last_agent；
    // last_agent 的兜底语义见 test/agent-archive-guard.test.mjs T1b——健康安装里不可达）
    assert.equal((await fetch(`${base}/api/agents/${second.id}`, { method: "DELETE" })).status, 200);
    const last = await fetch(`${base}/api/agents/lifeosagent`, { method: "DELETE" });
    assert.equal(last.status, 400);
    assert.equal((await last.json()).error.code, "admin_agent");
    const still = JSON.parse(await readFile(join(home, "agents", "lifeosagent", "agent.json"), "utf8"));
    assert.equal("archivedAt" in still, false, "拒绝时出厂 Agent 不受影响");
  } finally { server.close(); }
});


test("创建/归档助手会广播 agents_changed（前端据此自动刷新列表，不需要手动刷新）", async () => {
  const { server, base } = await start();
  const controller = new AbortController();
  try {
    const response = await fetch(`${base}/api/events?transport=sse`, { signal: controller.signal });   // 任务 0007：全局流（agents_changed 是回合级，全部连接都收）
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readUntil = async (needle, ms) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes(needle)) return true;
      }
      return false;
    };
    assert.ok(await readUntil("event: snapshot", 2000), "先收到快照");

    const created = await fetch(`${base}/api/agents`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Broadcast Probe" }),
    });
    assert.equal(created.status, 201);
    const probe = (await created.json()).agent;
    assert.ok(await readUntil("event: agents_changed", 3000), "创建后必须广播 agents_changed");

    buffer = "";
    assert.equal((await fetch(`${base}/api/agents/${probe.id}`, { method: "DELETE" })).status, 200);
    assert.ok(await readUntil("event: agents_changed", 3000), "归档后必须再广播一次");

    // 保存默认模型也可能改变头部显示（未覆盖会话跟随默认）→ 同样要广播
    buffer = "";
    const { mkdir, writeFile } = await import("node:fs/promises");
    const home = process.env.LIFEOS_HOME;
    await mkdir(join(home, "config"), { recursive: true });
    await writeFile(join(home, "config", "models.json"), JSON.stringify({ providers: { test: { api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "k", models: [{ id: "m1" }] } } }) + "\n");
    assert.equal((await fetch(`${base}/api/agents/lifeosagent/config`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ defaultProvider: "test", defaultModel: "m1" }),
    })).status, 200);
    assert.ok(await readUntil("event: agents_changed", 3000), "保存默认模型后必须广播");
  } finally { controller.abort(); server.close(); }
});

test("换头像（上传/reset）必须广播 agents_changed：img src 带 ?v=revision，广播到了图才即时换（反例：漏广播 → 用户手动刷新才见效）", async () => {
  const { server, base } = await start();
  const controller = new AbortController();
  try {
    const response = await fetch(`${base}/api/events?transport=sse`, { signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readUntil = async (needle, ms) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes(needle)) return true;
      }
      return false;
    };
    assert.ok(await readUntil("event: snapshot", 2000), "先收到快照");

    // 1×1 png（能过魔数嗅探）
    const PNG_1PX = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const uploaded = await fetch(`${base}/api/agents/lifeosagent/avatar`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ data: PNG_1PX }),
    });
    assert.equal(uploaded.status, 200);
    assert.ok(await readUntil("event: agents_changed", 3000), "换头像后必须广播 agents_changed");

    buffer = "";
    const reset = await fetch(`${base}/api/agents/lifeosagent/avatar`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reset: true }),
    });
    assert.equal(reset.status, 200);
    assert.ok(await readUntil("event: agents_changed", 3000), "reset 后必须再广播一次");
  } finally { controller.abort(); server.close(); }
});

test("T10（A9）：主人改名走 PUT /api/profile → 广播 agents_changed + GET /api/profile 即变（左栏不刷新就换名）", async () => {
  const { server, base } = await start();
  const controller = new AbortController();
  try {
    // 先预热（确保 owner 实体已存在、它的首建广播已经发完），再接 SSE——否则首建广播会污染断言。
    const before = await (await fetch(`${base}/api/profile`)).json();
    const response = await fetch(`${base}/api/events?transport=sse`, { signal: controller.signal });
    assert.equal(response.status, 200);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const readUntil = async (needle, ms) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        if (buffer.includes(needle)) return true;
      }
      return false;
    };
    assert.ok(await readUntil("event: snapshot", 2000), "先收到快照");
    buffer = "";

    const renamed = `xu-${Date.now().toString(36)}`;
    const put = await fetch(`${base}/api/profile`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: renamed }),
    });
    const putBody = await put.json();
    assert.equal(put.status, 200, JSON.stringify(putBody));
    assert.equal(putBody.name, renamed, "PUT 应答即新名");
    assert.ok(await readUntil("event: agents_changed", 3000), "改名后必须广播 agents_changed（活性：去掉 server.ts 的 broadcast → 本用例红）");
    if (process.env.T7_DEBUG === "1") console.log("[debug] buffer tail:", JSON.stringify(buffer.slice(-400)));
    const after = await (await fetch(`${base}/api/profile`)).json();
    assert.equal(after.name, renamed, "GET 即变（名字唯一载体 = 实体 agent.json）");

    // 归一化：空名/超长拒（与 agent 同一实现 normalizeAgentName）
    assert.equal((await fetch(`${base}/api/profile`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "   " }),
    })).status, 400);
  } finally { controller.abort(); server.close(); }
});


test("会话级 Pi 原生能力：打断 / steer / followUp / 思考级别 / 切模型（含 404 路径）", async () => {
  const { server, base, home } = await start();
  const { mkdir, writeFile } = await import("node:fs/promises");
  try {
    // 给测试家一份最小模型清单，才能验证"切模型成功"这条
    await mkdir(join(home, "config"), { recursive: true });
    await writeFile(join(home, "config", "models.json"), JSON.stringify({
      providers: {
        test: { api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "test-key", models: [{ id: "m1", name: "m1" }] },
        // 没配 key 的 provider：Pi 的 setModel 会抛 "No API key for …"，用来验证 409 原样带原因
        nokey: { api: "openai-completions", baseUrl: "http://127.0.0.1:1", models: [{ id: "m2", name: "m2" }] },
      },
    }) + "\n");
    const sid = (await (await fetch(`${base}/api/agents/lifeosagent/projects/workspace/sessions`, { method: "POST" })).json()).sessionId;

    // abort：空闲会话也安全；未知会话 404
    //
    // Task 0047：回执必须回答"真的打断了吗"。旧实现无条件 `aborted: true`，于是
    // “已经结束的一轮”也能反复点出「已请求打断」（evidence/backend-timeline.txt：三次 200、没有新回合）。
    // 新增：真的在跑 → true；空闲 → false（200，不是错误）；未知 → 404。
    assert.equal((await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}/abort`, { method: "POST" })).status, 200);
    const idleAbort = await (await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}/abort`, { method: "POST" })).json();
    assert.equal(idleAbort.aborted, false, "空闲会话上没有可打断的回合 → aborted 必须是 false（不许谎报成功）");
    assert.equal((await fetch(`${base}/api/agents/lifeosagent/sessions/nope/abort`, { method: "POST" })).status, 404);

    /*
     * 运行中投递（E 阶段）：空闲会话带 `behavior` → 409 `session_idle`，前端改发普通新回合。
     *
     * `behavior` 现在**只有一种队列**（不再分 steer / followUp），但参数仍然接受：
     * 外部脚本/curl 还传它时不该 400 —— 这里是那条"兼容但不区分"的断言。
     */
    for (const behavior of ["steer", "followUp"]) {
      const response = await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}/messages`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "插一句", behavior }),
      });
      assert.equal(response.status, 409, behavior);
      assert.equal((await response.json()).error.code, "session_idle", behavior);
    }
    assert.equal((await fetch(`${base}/api/agents/lifeosagent/sessions/nope/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "x", behavior: "steer" }),
    })).status, 404);

    // 思考级别：合法 200（回实际生效值）、非法 400、未知会话 404
    const thinking = await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}/thinking`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ level: "medium" }),
    });
    assert.equal(thinking.status, 200);
    const thinkingBody = await thinking.json();
    assert.ok(["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(thinkingBody.level), `回实际档位，得到 ${thinkingBody.level}`);
    assert.equal((await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}/thinking`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ level: "banana" }),
    })).status, 400);
    assert.equal((await fetch(`${base}/api/agents/lifeosagent/sessions/nope/thinking`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ level: "medium" }),
    })).status, 404);

    // 切模型：清单里有的 → 200；没有的 → 404
    const okModel = await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}/model`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "test", model: "m1" }),
    });
    assert.equal(okModel.status, 200, "清单里的模型应能切");
    const unknownModel = await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}/model`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "nope", model: "nope" }),
    });
    assert.equal(unknownModel.status, 404);
    assert.equal((await unknownModel.json()).error.code, "model_not_found");

    // 没配 key：409 + Pi 的原文案（之前这里会 500，且被压成"找不到"）
    const noKey = await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}/model`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "nokey", model: "m2" }),
    });
    assert.equal(noKey.status, 409);
    const noKeyBody = await noKey.json();
    assert.equal(noKeyBody.error.code, "model_rejected");
    assert.match(noKeyBody.error.message, /No API key for nokey\/m2/);

    // 会话不存在：404 session_not_found（与"模型不在清单里"区分开）
    const noSession = await fetch(`${base}/api/agents/lifeosagent/sessions/nope/model`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "test", model: "m1" }),
    });
    assert.equal(noSession.status, 404);
    assert.equal((await noSession.json()).error.code, "session_not_found");

    // 压缩：接线正确即可（测试家没有可用模型时 Pi 会报错 → 400）
    const compact = await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}/compact`, { method: "POST" });
    assert.ok([200, 400].includes(compact.status), `compact status=${compact.status}`);
  } finally { server.close(); }
});

test("失败分类：超时/网络/鉴权/中断/截断/空回复各有 kind（界面据此说人话）", async () => {
  const { server, base, home } = await start();
  try {
    const { writeFile } = await import("node:fs/promises");
    const sid = "22222222-3333-4444-8555-666666666666";
    const dir = join(home, "agents", "lifeosagent", "projects", "workspace", "sessions");
    // 必须串成一条链（parentId 指向上一环）：分支结构下投影只保留叶子路径，会误判"消息丢了"
    const entries = [
      { type: "session", version: 3, id: sid, timestamp: "2026-10-17T02:00:00.000Z", cwd: "" },
      { type: "message", id: "m1", parentId: sid, timestamp: "2026-10-17T02:00:00.001Z", message: { role: "user", content: "hi" } },
    ];
    const failures = [
      { content: [{ type: "text", text: "部分" }], stopReason: "error", errorMessage: "Request timed out." },
      { content: [], stopReason: "aborted" },
      { content: [], stopReason: "stop" },
      { content: [], stopReason: "error", errorMessage: "fetch failed" },
      { content: [], stopReason: "error", errorMessage: "401 Unauthorized" },
      { content: [{ type: "text", text: "被截断" }], stopReason: "length" },
    ];
    failures.forEach((message, index) => {
      entries.push({ type: "message", id: `m${index + 2}`, parentId: index === 0 ? "m1" : `m${index + 1}`, timestamp: "2026-10-17T02:00:00.002Z", message: { role: "assistant", ...message } });
    });
    await writeFile(join(dir, `2026-10-17T02-00-00-000Z_${sid}.jsonl`), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    const { messages } = await (await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}`)).json();
    const kinds = messages.filter((m) => m.role === "assistant").map((m) => m.failure);
    assert.deepEqual(kinds, ["timeout", "aborted", "empty", "network", "auth", "truncated"]);
    assert.equal(messages[1].error, "Request timed out.", "原始原因保留给界面展示");
    // 失败块要显示时刻：没有时间戳，历史失败会被误读成"现在一直在超时"（2026-10-26 实测）
    assert.ok(messages.every((m) => typeof m.at === "number"), "每条消息都应带时间戳");
  } finally { server.close(); }
});

test("默认模型跟随：没被 /model 覆盖过的会话跟随 Agent 默认；覆盖过的不跟随", async () => {
  const { server, base, home } = await start();
  try {
    const { mkdir, writeFile } = await import("node:fs/promises");
    await mkdir(join(home, "config"), { recursive: true });
    await writeFile(join(home, "config", "models.json"), JSON.stringify({
      providers: { test: { api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "k", models: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] } },
    }) + "\n");

    const save = async (model) => {
      const response = await fetch(`${base}/api/agents/lifeosagent/config`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ defaultProvider: "test", defaultModel: model }),
      });
      assert.equal(response.status, 200);
      return await response.json();
    };
    await save("m1");
    const sid = (await (await fetch(`${base}/api/agents/lifeosagent/projects/workspace/sessions`, { method: "POST" })).json()).sessionId;
    const meta = async () => (await (await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}`)).json()).meta;

    assert.equal((await meta()).model.id, "m1", "新会话用默认模型");
    assert.equal((await meta()).modelOverridden, false);
    assert.equal((await meta()).running, false, "meta 要带 running（前端判丢前先查它）");

    const followed = await save("m2");
    assert.equal(followed.applied, 1, "未覆盖的打开中会话要跟随新默认");
    assert.equal((await meta()).model.id, "m2");

    const switched = await fetch(`${base}/api/agents/lifeosagent/sessions/${sid}/model`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "test", model: "m3" }),
    });
    assert.equal(switched.status, 200);
    assert.equal((await meta()).modelOverridden, true, "/model 后要有覆盖标记");

    const kept = await save("m1");
    assert.equal(kept.applied, 0, "覆盖过的会话不跟随默认");
    assert.equal((await meta()).model.id, "m3", "用户的选择不能被默认改掉");
  } finally { server.close(); }
});

test("重开会话（跨进程重启）：没被 /model 覆盖过的一律跟随最新默认；覆盖过的保留选择", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-restart-"));
  await installHome(process.cwd(), home);
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), JSON.stringify({
    providers: { test: { api: "openai-completions", baseUrl: "http://127.0.0.1:1", apiKey: "k", models: [{ id: "m1" }, { id: "m2" }, { id: "m3" }] } },
  }) + "\n");

  const sessionsDir = join(home, "agents", "lifeosagent", "projects", "workspace", "sessions");
  await mkdir(sessionsDir, { recursive: true });
  const write = async (sid, extra) => {
    const entries = [
      { type: "session", version: 3, id: sid, timestamp: "2026-10-20T03:00:00.000Z", cwd: "" },
      { type: "model_change", id: "e1", parentId: sid, timestamp: "2026-10-20T03:00:00.001Z", provider: "test", modelId: extra.model },
      ...(extra.entries ?? []),
      { type: "message", id: "e-user", parentId: "e-chain", timestamp: "2026-10-20T03:00:00.009Z", message: { role: "user", content: "hi" } },
    ];
    // 把 parentId 串成一条链（避免分支：投影只保留叶子路径）
    let parent = "e1";
    for (const entry of entries.slice(2, -1)) { entry.parentId = parent; parent = entry.id; }
    entries[entries.length - 1].parentId = parent;
    const timestamped = `2026-10-20T03-00-00-000Z_${sid}.jsonl`;
    await writeFile(join(sessionsDir, timestamped), entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  };

  const plain = "33333333-4444-4555-8666-777777777777";
  const overridden = "44444444-5555-4666-8777-888888888888";
  const legacy = "55555555-6666-4777-8888-999999999999";
  await write(plain, { model: "m1", entries: [{ type: "custom", id: "e2", customType: "lifeos_default_model", data: { provider: "test", id: "m1" } }] });
  await write(overridden, {
    model: "m2",
    entries: [
      { type: "custom", id: "e2", customType: "lifeos_default_model", data: { provider: "test", id: "m1" } },
      { type: "custom", id: "e3", customType: "lifeos_model_override", data: { provider: "test", id: "m2" } },
    ],
  });
  await write(legacy, { model: "m2" });

  // 默认改成 m3（此时三个会话都不在内存里）
  await writeFile(join(home, "agents", "lifeosagent", "projects", "workspace", "config.json"),
    JSON.stringify({ schemaVersion: 1, defaultProvider: "test", defaultModel: "m3" }) + "\n");

  const server = await startOn(home);
  try {
    const metaOf = async (sid) => (await (await fetch(`${server.base}/api/agents/lifeosagent/sessions/${sid}`)).json()).meta;
    assert.equal((await metaOf(plain)).model.id, "m3", "未覆盖的会话重开后跟随最新默认");
    assert.equal((await metaOf(overridden)).model.id, "m2", "覆盖过的会话保留用户选择");
    assert.equal((await metaOf(legacy)).model.id, "m3", "旧会话没被 /model 覆盖过 → 跟随默认（不靠值猜）");
  } finally { server.server.close(); }
});

// Task 0014 · T22：对话会话**空闲**时用户可以直接发言（旧行为是永久 409，已推翻）。
// 这条用例替换掉原来的 `peer_conversation_readonly` 断言：会话来源不决定发言权。
test("对话会话（Agent↔Agent）空闲时，用户可以直接发言：202（不再是 409）", async () => {
  const { server, base, home } = await start();
  try {
    const created = await fetch(`${base}/api/agents`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Peer Api Target" }),
    });
    assert.equal(created.status, 201, "建目标 Agent 应成功（POST 创建返回 201）");
    const target = (await created.json()).agent;
    const peer = await peerConversation("lifeosagent", target.id, "workspace", home);
    assert.ok(peer.ok, "对话会话应当能建出来");

    const response = await fetch(`${base}/api/agents/${target.id}/sessions/${peer.conversation.sessionId}/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "我来接着说" }),
    });
    assert.equal(response.status, 202, "空闲的对话会话必须接受用户发言");
    const body = await response.json();
    assert.equal(body.accepted, true);
    assert.equal(typeof body.turnId, "string", "202 要带回 turnId（回流绑定与排查都要它）");
  } finally { server.close(); }
});

// Task 0014 · T23：同一条会话**在跑**时拒绝新回合 —— 与普通会话完全同一条规则。
// 这里让模型不可用来造"在跑"：`prompt` 是打桩的（不联网），回合会停在我们控制的位置。
test("同一会话在跑时再发新回合：409 session_running（对话会话与普通会话同一条规则）", async () => {
  const { server, base, home } = await start();
  try {
    const created = await fetch(`${base}/api/agents`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "Peer Busy Target" }),
    });
    const target = (await created.json()).agent;
    const peer = await peerConversation("lifeosagent", target.id, "workspace", home);
    assert.ok(peer.ok);
    const sid = peer.conversation.sessionId;

    // 打桩：把这一轮挂住（不调模型），这样"在跑"是确定的
    const { getSession } = await import("../src/agent-host.ts");
    const { sessionBusyOf } = await import("../src/agent-host.ts");
    const state = await getSession(target.id, sid, home);
    assert.ok(state !== undefined);
    // 打桩：把这一轮挂住（不调模型）。`promptCalled` 用来**确定它真的进去了**——
    // 只按时间轮询会让这条用例偶发红（实测：`prompt` 还没被调到就发了第二轮，
    // 有时刚好仍在占位窗口里 → 409，有时占位已释放 → 202，见 log.md 的 flaky 记录）。
    let release;
    let promptCalled = false;
    state.session.prompt = async () => {
      promptCalled = true;
      await new Promise((resolve) => { release = resolve; });
    };
    Object.defineProperty(state.session, "model", { value: undefined, configurable: true });

    const first = await fetch(`${base}/api/agents/${target.id}/sessions/${sid}/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "第一轮" }),
    });
    assert.equal(first.status, 202, `空闲时第一轮应被受理（实际 ${first.status}：${await first.text()}）`);

    // 等到"这一轮确实在跑"：占位在、且 prompt 已被调用（两个条件都成立才算确定）
    for (let i = 0; i < 250 && !(promptCalled && sessionBusyOf(target.id, sid)); i += 1) await new Promise((r) => setTimeout(r, 20));
    assert.equal(promptCalled, true, "打桩的 prompt 必须已被调用（否则这一轮还没真正开始）");
    assert.equal(sessionBusyOf(target.id, sid), true, "第一轮应当处于在跑");

    const second = await fetch(`${base}/api/agents/${target.id}/sessions/${sid}/messages`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "第二轮" }),
    });
    assert.equal(second.status, 409, "在跑时必须拒绝新回合");
    const body = await second.json();
    assert.equal(body.error.code, "session_running");
    assert.match(body.error.message, /等它跑完|behavior|打断/, "提示要给出三种出口（review §4 交付四问；不再有\"插话\"）");

    /*
     * Task 0047：在跑时 abort 必须回 `aborted: true`，而且**只能这么回**。
     * 这是“空闲回 false”那条的另一面 —— 两条一起才能证明这个布尔真的在表达事实，
     * 而不是“只要请求到了就 true”。
     */
    const abortBusy = await (await fetch(`${base}/api/agents/${target.id}/sessions/${sid}/abort`, { method: "POST" })).json();
    assert.equal(abortBusy.aborted, true, "真的在跑时 abort 要回 aborted:true");

    release?.();
    // 等回合收尾（打桩的 prompt 返回后，runTurn 会走完）
    for (let i = 0; i < 250 && sessionBusyOf(target.id, sid); i += 1) await new Promise((r) => setTimeout(r, 20));
  } finally { server.close(); }
});

test("会话列表的失败态：最后一条 assistant 以 error 结束才带 failure（历史失败不算）", async () => {
  const { server, base, home } = await start();
  const { readdir, readFile, writeFile } = await import("node:fs/promises");
  try {
    const list = await (await fetch(`${base}/api/agents/lifeosagent/sessions`)).json();
    const sid = list.items[0].sessionId;
    const dir = join(home, "agents", "lifeosagent", "projects", "workspace", "sessions");
    const file = (await readdir(dir)).find((name) => name.includes(sid));
    assert.ok(file !== undefined);
    const path = join(dir, file);
    const original = await readFile(path, "utf8");

    // 造现场：最后追加一条"以 error 结束"的 assistant 消息
    const errored = JSON.stringify({
      type: "message", id: "err-probe", parentId: null, timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "error", errorMessage: "fetch failed: ECONNREFUSED" },
    });
    await writeFile(path, `${original.trimEnd()}\n${errored}\n`, "utf8");
    // 2026-11-04 用户裁决：**失败也看已读** —— 一次结束 = 一条未读，两种结果规则相同。
    // 直接改文件不会产生"未读"事实，所以这里显式补一条（真实链路里 recordCompletion 会做）。
    const { sessionViewsOf } = await import("../src/session-views.ts");
    await sessionViewsOf().load();
    sessionViewsOf().markCompleted("lifeosagent", sid, new Date().toISOString(), "workspace", { state: "error", failureKind: "network" });
    const after = await (await fetch(`${base}/api/agents/lifeosagent/sessions`)).json();
    const item = after.items.find((entry) => entry.sessionId === sid);
    assert.ok(item !== undefined);
    // 任务 0005：失败信息升级为 `activity.failure = {kind, detail}`，
    // `detail` 是落盘原文（不脱敏、不截断 —— 用户 2026-11-03 裁决）。
    assert.equal(item.activity.state, "failure", "最后一条 assistant 以 error 结束 → 失败态");
    assert.equal(item.activity.failure.kind, "network", "连不上 → classifyFailure 归为 network");
    assert.equal(item.activity.failure.detail, "fetch failed: ECONNREFUSED", "detail = 落盘原文");

    // 历史失败不该盖住当前状态：再追加一条正常 assistant 消息 → failure 消失
    const ok = JSON.stringify({
      type: "message", id: "ok-probe", parentId: null, timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [{ type: "text", text: "恢复了" }], stopReason: "end_turn" },
    });
    await writeFile(path, `${original.trimEnd()}\n${errored}\n${ok}\n`, "utf8");
    const recovered = await (await fetch(`${base}/api/agents/lifeosagent/sessions`)).json();
    // 2026-11-04 用户裁决：**失败历史要一直算到用户看过为止**，后来的成功不会抹掉它。
    // 用户原话：「如果我没有看过的话，就要显示失败，如果我看过了就不显示」。
    // （此前的断言是"之后又有正常回复 → 不再算失败"，那是旧语义，已被用户实测否掉：
    //   某会话 08:32/09:19/09:34 连续失败、09:39 成功，界面上却完全看不到失败。）
    assert.equal(recovered.items.find((entry) => entry.sessionId === sid).activity.state, "failure",
      "失败过且未查看 → 即使后来成功，仍要显示失败（直到用户查看）");
  } finally { server.close(); }
});

test("媒体库接口：目录查询（中文关键词）+ 素材字节 + 非法/缺失路径的失败语义", async () => {
  const { server, base, home } = await start();
  try {
    const { addEntry } = await import("../src/media.ts");
    const PNG_1PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
    await addEntry(home, { id: "calm-otter", kind: "avatar", pack: "test", buffer: PNG_1PX, keywords: ["海豹", "平静", "calm"], source: "test", license: "CC0-1.0" });
    await addEntry(home, { id: "blush", kind: "emoji", pack: "test", buffer: PNG_1PX, keywords: ["微笑", "smile"], source: "test", license: "CC-BY-4.0" });

    // 中文检索命中
    const catalog = await fetch(`${base}/api/media/catalog?q=${encodeURIComponent("海豹")}`);
    assert.equal(catalog.status, 200);
    const catalogBody = await catalog.json();
    assert.deepEqual(catalogBody.items.map((item) => item.id), ["calm-otter"]);
    assert.deepEqual(catalogBody.stats, { avatar: 1, emoji: 1, totalBytes: PNG_1PX.length * 2, packs: ["test"] });

    // kind 过滤
    const emojiOnly = await (await fetch(`${base}/api/media/catalog?kind=emoji`)).json();
    assert.deepEqual(emojiOnly.items.map((item) => item.id), ["blush"]);

    // 素材字节：200 + 正确 mime
    const image = await fetch(`${base}/api/media/calm-otter`);
    assert.equal(image.status, 200);
    assert.equal(image.headers.get("content-type"), "image/png");
    assert.equal((await image.arrayBuffer()).byteLength, PNG_1PX.length);

    // 失败语义：非法 kind / 非法 id / 不存在 / 登记了但文件丢了
    assert.equal((await fetch(`${base}/api/media/catalog?kind=nope`)).status, 400);
    const badId = await fetch(`${base}/api/media/Bad`);
    assert.equal(badId.status, 400);
    assert.equal((await badId.json()).error.code, "invalid_media_id");
    const missing = await fetch(`${base}/api/media/nope`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, "media_not_found");
    const { rm } = await import("node:fs/promises");
    const { join } = await import("node:path");
    await rm(join(home, "media", "avatar", "calm-otter.png"));
    const gone = await fetch(`${base}/api/media/calm-otter`);
    assert.equal(gone.status, 404);
    assert.equal((await gone.json()).error.code, "media_file_missing");
  } finally { server.close(); }
});

/**
 * 会话图片的只读取回（Task 0016 · P3-S1）。
 *
 * 这个端点的存在理由是**减体积**：`GET /sessions/:sid` 之前把每张图 base64 内联
 * （最大会话 33.58 MB 图片、全库 63 个会话 152 MB、图片占 66%），
 * 上行 5.26 MB/s → 一次打开光上传 4.1 s。改成引用后响应回到 KB 级。
 *
 * 但它同时是**文件系统的只读出口**，所以四条失败路径一条都不能少。
 */
test("GET /api/attachment：根内的图片能取回，字节与源文件一致", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-attach-api-"));
  await installHome(process.cwd(), home);
  await mkdir(join(home, "img"), { recursive: true });
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  await writeFile(join(home, "img", "shot.png"), bytes);
  const { server, base } = await startOn(home);
  try {
    const response = await fetch(`${base}/api/attachment?path=${encodeURIComponent(join(home, "img", "shot.png"))}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(Buffer.from(await response.arrayBuffer()).equals(bytes), true);
  } finally { server.close(); }
});

test("GET /api/attachment 失败路径：缺参数 400 / 非图片 400 / 越界 403 / 不存在 404", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-attach-api-"));
  await installHome(process.cwd(), home);
  await writeFile(join(home, "note.txt"), "hi");
  const { server, base } = await startOn(home);
  try {
    const cases = [
      ["", 400, "invalid_request"],
      [`?path=${encodeURIComponent(join(home, "note.txt"))}`, 400, "not_an_image"],
      // `/etc/hosts.png` 在根外：先过"是不是图片"，再被根判定拒
      ["?path=%2Fetc%2Fhosts.png", 403, "path_not_allowed"],
      [`?path=${encodeURIComponent(join(home, "gone.png"))}`, 404, "attachment_not_found"],
    ];
    for (const [query, status, code] of cases) {
      const response = await fetch(`${base}/api/attachment${query}`);
      assert.equal(response.status, status, `query=${query}`);
      assert.equal((await response.json()).error.code, code, `query=${query}`);
    }
  } finally { server.close(); }
});

test("会话详情响应里不再内联图片（引用化回归锁）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-attach-api-"));
  await installHome(process.cwd(), home);
  process.env.LIFEOS_HOME = home;

  // 图片放在家目录内（等注册根 = 家目录，所以 URL 一定允许取回）
  await mkdir(join(home, "shots"), { recursive: true });
  const imagePath = join(home, "shots", "a.png");
  const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  await writeFile(imagePath, imageBytes);

  /*
   * 直接写会话文件（不走 API 建会话）：Pi 对"还没有消息的会话"延迟落盘，
   * 而我们要的正是**已有历史**的会话详情。
   * 写进去的内容是 D7 之后的真实形态：toolResult 里**只有引用行**，没有 base64。
   */
  const sessionsDir = join(home, "agents", "lifeosagent", "projects", "workspace", "sessions");
  await mkdir(sessionsDir, { recursive: true });
  const sessionId = "01a1ffff-0000-7000-8000-000000000001";
  const file = join(sessionsDir, `2026-11-16T00-00-00-000Z_${sessionId}.jsonl`);
  const entries = [
    { type: "session", version: 3, id: sessionId, timestamp: "2026-11-16T00:00:00.000Z", cwd: "" },
    { type: "message", id: "t1", parentId: sessionId, timestamp: "2026-11-16T00:00:01.000Z",
      message: { role: "assistant", content: [
        { type: "text", text: "看图" },
        { type: "toolCall", id: "c1", name: "read", arguments: { path: imagePath } }] } },
    { type: "message", id: "t2", parentId: "t1", timestamp: "2026-11-16T00:00:02.000Z",
      message: { role: "toolResult", toolCallId: "c1", toolName: "read", isError: false,
        content: [{ type: "text", text: `screenshot ${imagePath} 10x10 1KB` }] } },
  ];
  await writeFile(file, entries.map((line) => JSON.stringify(line)).join("\n") + "\n");

  const { server, base } = await startOn(home);
  try {
    const detail = await fetch(`${base}/api/agents/lifeosagent/sessions/${sessionId}`);
    assert.equal(detail.status, 200);
    const text = await detail.text();
    // 三条锁：没有内联 base64 / 有引用 URL / 引用点进去真的能取回同一份字节
    assert.equal(text.includes("data:image/"), false, "响应里仍有内联 base64 —— P3-S1 被回退了");
    const parsed = JSON.parse(text);
    const images = parsed.messages.flatMap((message) => message.blocks ?? [])
      .flatMap((block) => block.images ?? []);
    assert.equal(images.length, 1, "应有一条工具图");
    assert.ok(typeof images[0].url === "string" && images[0].url.startsWith("/api/attachment?path="), "工具图不是引用形态");
    assert.equal(images[0].data, undefined, "引用形态不应同时带 base64");

    const fetched = await fetch(`${base}${images[0].url}`);
    assert.equal(fetched.status, 200);
    assert.equal(Buffer.from(await fetched.arrayBuffer()).equals(imageBytes), true);
  } finally { server.close(); }
});

/**
 * 会话详情分页（Task 0016 · P3-S3）。
 *
 * 为什么需要：实测一个 3212 条 entry 的会话响应 3.12 MB，而首屏只渲染最后 50 条 = 0.15 MB。
 * Slow-4G（1.6 Mbps）下 3.12 MB ≈ 15.6 s、0.48 MB（tail=200）≈ 2.4 s。
 * 也就是说 99% 的字节用户当场看不到，却要等它传完。
 *
 * 兼容是硬要求：**不传 `tail` 时行为必须与改前完全一致**（桌面、peer 路径、既有测试都依赖它）。
 */
test("GET /sessions/:sid?tail=N：只返回最后 N 条 + total/tailStart", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-tail-"));
  await installHome(process.cwd(), home);
  const sessionsDir = join(home, "agents", "lifeosagent", "projects", "workspace", "sessions");
  await mkdir(sessionsDir, { recursive: true });
  const sessionId = "01a1ffff-0000-7000-8000-0000000000aa";
  const entries = [{ type: "session", version: 3, id: sessionId, timestamp: "2026-11-17T00:00:00.000Z", cwd: "" }];
  for (let i = 0; i < 30; i += 1) {
    entries.push({
      type: "message", id: `m${i}`, parentId: i === 0 ? sessionId : `m${i - 1}`,
      timestamp: `2026-11-17T00:00:${String(i).padStart(2, "0")}.000Z`,
      message: { role: "user", content: [{ type: "text", text: `第 ${i + 1} 条` }] },
    });
  }
  await writeFile(join(sessionsDir, `2026-11-17T00-00-00-000Z_${sessionId}.jsonl`),
    entries.map((line) => JSON.stringify(line)).join("\n") + "\n");

  const { server, base } = await startOn(home);
  try {
    const full = await (await fetch(`${base}/api/agents/lifeosagent/sessions/${sessionId}`)).json();
    assert.equal(full.messages.length, 30, "不传 tail：必须仍然返回全部（兼容）");
    assert.equal(full.total, 30);
    assert.equal(full.tailStart, 0);

    const tail10 = await (await fetch(`${base}/api/agents/lifeosagent/sessions/${sessionId}?tail=10`)).json();
    assert.equal(tail10.messages.length, 10);
    assert.equal(tail10.total, 30);
    assert.equal(tail10.tailStart, 20, "tailStart 必须等于『全会话下标里的起点』");
    // 内容必须是**最后 10 条**，不是前 10 条
    assert.equal(tail10.messages[9].text, "第 30 条");
    assert.equal(tail10.messages[0].text, "第 21 条");

    // 边界：tail 大于总数 → 等同于全量；tail=0 / 非数字 → 至少 1 条（不返回空）
    const big = await (await fetch(`${base}/api/agents/lifeosagent/sessions/${sessionId}?tail=999`)).json();
    assert.equal(big.messages.length, 30);
    const one = await (await fetch(`${base}/api/agents/lifeosagent/sessions/${sessionId}?tail=0`)).json();
    assert.equal(one.messages.length, 1, "tail=0 不该把消息清空（下限 1）");
  } finally { server.close(); }
});

/*
 * 列表聚合端点（Task 0016 · 剩余项 #6）。
 *
 * 动机：打开列表要 1 次 `/projects` + 每个项目 1 次 `/sessions`。本机 0.31 s 不痛，
 * 但走隧道时是 3 次**串行 RTT**（≈0.9 s）—— 字节不多，往返太多。
 *
 * 形状纪律（api 规范 2.7）：`/groups` 内部调的是 `listAgentProjects` + `sessionRowsOf`，
 * 所以它返回的项目与行必须与旧端点**逐字段相等**。这条断言就是"没有第二份形状"的证据：
 * 它不检查"有没有某些字段"，而是把两边整个 JSON 比一遍。
 */
test("GET /api/agents/:id/groups 与 /projects + 每项目 /sessions 逐字段一致", async () => {
  const { server, base } = await start();
  try {
    const groupsRes = await fetch(`${base}/api/agents/lifeosagent/groups`);
    assert.equal(groupsRes.status, 200);
    const groups = (await groupsRes.json()).items;
    assert.ok(Array.isArray(groups) && groups.length > 0, "至少要有一个分组");

    const projects = (await (await fetch(`${base}/api/agents/lifeosagent/projects`)).json()).items;
    for (const group of groups) {
      const expected = projects.find((item) => item.id === group.project.id);
      assert.ok(expected !== undefined, `分组里的项目 ${group.project.id} 必须也在 /projects 里`);
      assert.deepEqual(group.project, expected, "项目对象必须与 /projects 完全一致（不得另拼）");
      const rows = (await (await fetch(`${base}/api/agents/lifeosagent/projects/${group.project.id}/sessions`)).json()).items;
      assert.deepEqual(group.sessions, rows, `${group.project.id} 的行必须与 /sessions 完全一致`);
    }
    assert.equal(groups.length, projects.length, "分组数 = 项目数（一个都不能少）");
  } finally { server.close(); }
});

test("GET /api/agents/:id/groups 未知 Agent → 404 agent_not_found（失败路径）", async () => {
  const { server, base } = await start();
  try {
    const response = await fetch(`${base}/api/agents/nobody/groups`);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error.code, "agent_not_found");
  } finally { server.close(); }
});
