#!/usr/bin/env node
// peer 会话演示夹具（Task 0002 · 补充缺陷的真机验证用）。
//
// 造一条「Life Agent → Frontend Developer」的 peer 会话（会话建在 fd 名下、对端 = Life Agent），
// 标题走 Pi API（appendSessionInfo）。用途：验证会话行参与者头像（Agent↔Agent 的 me 一侧
// 应是 owner Agent，不是用户）与标题方向（与 <发起方> 的对话）。
//
//   LIFEOS_HOME=~/.lifeos-dev/0002 API_URL=http://127.0.0.1:43143 node scripts/seed-peer-demo.mjs
import { peerConversation } from "../src/peer.ts";
import { getSession } from "../src/agent-host.ts";

const home = process.env.LIFEOS_HOME ?? "";
const API_URL = process.env.API_URL ?? "http://127.0.0.1:43143";
const real = (await import("node:os")).homedir() + "/.lifeos";
const { resolve } = await import("node:path");
if (home === "" || home === "/" || home === resolve(real) || home.startsWith(resolve(real) + "/") || !home.includes(".lifeos-dev")) {
  throw new Error(`LIFEOS_HOME 只认 ~/.lifeos-dev/<task> 形态，拒绝：${home || "(空)"}`);
}

const list = await (await fetch(`${API_URL}/api/agents`)).json();
let fd = (list.items ?? []).find((agent) => agent.name === "Frontend Developer");
if (fd === undefined) {
  // `POST /api/agents` 返回 `{ agent }`（不是裸 agent）——原来这里把整包当 agent 用，
  // fdId 会是 undefined（2026-12-10 Task 0009 卡到 404 才发现）。
  const created = await (await fetch(`${API_URL}/api/agents`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Frontend Developer", description: "演示成员 fd" }),
  })).json();
  fd = created.agent;
  if (fd === undefined) throw new Error(`建 fd 失败：${JSON.stringify(created)}`);
}
const fdId = fd.id;
console.log("fd:", fdId, fd.name);
// 头像夹具（Task 0009）：会话行的 me 一侧要验证"用的是实体头像（图像）"，
// 所以 fd 必须有图（没图时 AgentAvatar 回落到首字母，那句断言就测不到点子上）。
// 1×1 PNG：只求 "有图 + 能取到 src"，形状大小由 CSS 决定（会话行 16px）。
if (fd.avatar === undefined) {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const res = await fetch(`${API_URL}/api/agents/${fdId}/avatar`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ data: png }),
  });
  if (!res.ok) throw new Error(`给 fd 写头像失败：${res.status} ${await res.text()}`);
  console.log("fd 头像已写入（会话行 me 侧断言需要图像）");
}
const host = (list.items ?? []).find((agent) => agent.name === "Life Agent");
const source = host === undefined ? "demo-coder" : host.id;
const conv = await peerConversation(source, fdId, "workspace", home, { newSession: true });
if (!conv.ok) throw new Error(JSON.stringify(conv));
const sid = conv.conversation.sessionId;
const state = await getSession(fdId, sid, home);
state?.session.sessionManager.appendSessionInfo(`与 ${host?.name ?? source} 的对话`);
state?.session.sessionManager.appendMessage({ role: "user", content: [{ type: "text", text: "看看你的 peer 会话行头像" }], timestamp: Date.now() });
console.log(`peer 会话已造：${fdId}/${sid}（对端=${source}，标题=与 ${host?.name ?? source} 的对话）`);
