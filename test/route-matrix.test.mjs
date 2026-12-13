// C2 路由矩阵：**从源码里枚举 `/api/*` 路由**，逐条按 `apiAccessOf()` 分类；
// 凡分类为 owner-only 的，用**访客 cookie** 打一次 → 必须 403。
//
// 为什么从源码读：手写一份"要测哪些路由"的清单，加路由时必然漏（reviewer 那个洞就是这么来的）。
// 源码是唯一事实源，测试直接吃它。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";
import { apiAccessOf, PRINCIPAL_SCOPED, PUBLIC_PATHS } from "../src/authorize/routes.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;
let guestCookie;

before(async () => {
  home = await mkdtemp(join(tmpdir(), "lifeos-route-matrix-"));
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));

  const api = async (path, init = {}) => {
    const response = await fetch(`${base}${path}`, { ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) } });
    const text = await response.text();
    let body;
    try { body = JSON.parse(text); } catch { body = text; }
    return { status: response.status, body, headers: response.headers };
  };
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", { method: "POST", body: JSON.stringify({ allowed: [SCOPE] }) })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  guestCookie = (reg.headers.get("set-cookie") ?? "").split(";")[0];
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  closeGuestDb();
});

/** 从源码抓 `/api/*` 路由（method + 路径）。**源码是唯一事实源**：枚举跟着注册点走 ——
 * 路由段拆在各自模块（`registerGuestRoutes` / `registerRoomRoutes` 一行接入 server.ts），
 * 只读 server.ts 会漏掉整段路由（B7 · Fix 5 实测漏 36 条：访客 29 + 房间 7，`:roomId` 替换成了死代码）。
 * 新增 `register*Routes` 模块时把文件加进这个清单；漏登记的表现是抓到的路由数下降、活性下限变红。 */
async function routesFromSource() {
  const files = ["server.ts", "guest/routes.ts", "rooms/routes.ts"];
  const found = new Map();
  for (const file of files) {
    const source = await readFile(join(process.cwd(), "src", file), "utf8");
    for (const match of source.matchAll(/app\.(get|post|put|patch|delete)\("(\/api\/[^"]*)"/g)) {
      found.set(`${match[1].toUpperCase()} ${match[2]}`, { method: match[1].toUpperCase(), path: match[2] });
    }
  }
  return [...found.values()];
}

/** 把 `:param` 换成具体值（路由存在性不是本用例要验的，403 在处理器之前就返回）。 */
const concrete = (path) => path
  .replace(":id", AGENT)
  .replace(":roomId", "probe-room")
  .replace(":pid", "workspace")
  .replace(":sessionId", "probe-session-0000")
  .replace(":entryId", "probe-entry")
  .replace(":callId", "probe-call")
  .replace(":itemId", "probe-item")
  .replace(":taskId", "0001")
  .replace(":code", "PROBE")
  .replace(":taskDir", "probe");

test("C2 路由矩阵：每个 owner-only 端点，访客 cookie → 403 forbidden", async () => {
  const routes = await routesFromSource();
  // 活性下限（testing 2.4）：低于它说明枚举漏了注册模块（回归到 B7 · Fix 5 之前只读 server.ts 的状态）。
  // 实测口径：server 86 + 访客 29 + 房间 7 = 122；门槛 110 留余量，未来新增路由不计入门槛。
  assert.ok(routes.length >= 110, `应抓到 110+ 条 /api 路由，实际 ${routes.length}`);

  const ownerRoutes = routes.filter((route) => apiAccessOf(route.method, route.path) === "owner");
  assert.ok(ownerRoutes.length > 50, `owner-only 应占多数，实际 ${ownerRoutes.length}/${routes.length}`);

  const failures = [];
  for (const route of ownerRoutes) {
    const response = await fetch(`${base}${concrete(route.path)}`, {
      method: route.method,
      headers: { "content-type": "application/json", cookie: guestCookie },
      ...(route.method === "GET" || route.method === "DELETE" ? {} : { body: "{}" }),
    });
    if (response.status !== 403) failures.push(`${route.method} ${route.path} → ${response.status}`);
  }
  assert.deepEqual(failures, [], `这些 owner-only 端点没挡住访客：\n${failures.join("\n")}`);
});

test("C2 路由矩阵：reviewer 点名的几类都算 owner-only", () => {
  const mustBeOwner = [
    ["GET", "/api/tasks"], ["GET", "/api/projects"], ["GET", "/api/days"],
    ["POST", "/api/tasks/merge"],
    ["GET", "/api/agents/:id/sessions"], ["GET", "/api/agents/:id/sessions/:sessionId/entries"],
    ["POST", "/api/agents/:id/sessions/:sessionId/messages"], ["POST", "/api/agents/:id/projects/:pid/sessions"],
    ["GET", "/api/review/comments"], ["POST", "/api/review/diff"], ["GET", "/api/review/blob"],
    ["GET", "/api/runtime"], ["POST", "/api/runtime/freeze"], ["POST", "/api/runtime/drain"],
    // 房间（R1 · B1）：六条全默认拒绝 —— 建房/列表/详情/发消息/分页/状态读（房间是主人的数据面）。
    // B7 加第七条：POST /:id/read 未读推进，同一套默认拒绝。
    ["POST", "/api/rooms"], ["GET", "/api/rooms"], ["GET", "/api/rooms/:id"],
    ["POST", "/api/rooms/:id/messages"], ["GET", "/api/rooms/:id/messages"], ["GET", "/api/rooms/:id/state"],
    ["POST", "/api/rooms/:id/read"],
  ];
  for (const [method, path] of mustBeOwner) {
    assert.equal(apiAccessOf(method, path), "owner", `${method} ${path} 应为 owner-only`);
  }
});

test("C2 路由矩阵：principal 端点仍是「按身份过滤」而不是 owner-only（访客不会 403）", async () => {
  // 这几条要放行到处理器（处理器再按 principal 收窄），否则访客界面直接坏。
  const allowedForGuest = [
    ["GET", "/api/agents"],
    ["GET", "/api/me"],
    ["GET", "/api/fs/roots"],
    ["GET", "/api/media/catalog"],
    ["PUT", "/api/events/focus"],
  ];
  for (const [method, path] of allowedForGuest) {
    assert.equal(apiAccessOf(method, path), "principal", `${method} ${path} 应为 principal`);
  }
  const agents = await fetch(`${base}/api/agents`, { headers: { cookie: guestCookie } });
  assert.equal(agents.status, 200);
  const lan = await fetch(`${base}/api/lan`);
  assert.equal(lan.status, 200, "白名单仍无需身份");
  assert.deepEqual(PUBLIC_PATHS.length, 4);
  assert.ok(PRINCIPAL_SCOPED.length >= 4);
});

test("C2：访客打 /api/agents/:id/sessions 与 POST messages 都是 403（reviewer 实测的那两条）", async () => {
  const sessions = await fetch(`${base}/api/agents/${AGENT}/sessions`, { headers: { cookie: guestCookie } });
  assert.equal(sessions.status, 403);
  assert.equal((await sessions.json()).error.code, "forbidden");

  const messages = await fetch(`${base}/api/agents/${AGENT}/sessions/whatever/messages`, {
    method: "POST", headers: { "content-type": "application/json", cookie: guestCookie }, body: JSON.stringify({ text: "x" }),
  });
  assert.equal(messages.status, 403, "POST messages 必须挡住（能发消息等于能花主人的模型额度）");

  const tasks = await fetch(`${base}/api/tasks`, { headers: { cookie: guestCookie } });
  assert.equal(tasks.status, 403);
  const runtime = await fetch(`${base}/api/runtime`, { headers: { cookie: guestCookie } });
  assert.equal(runtime.status, 403);
});
