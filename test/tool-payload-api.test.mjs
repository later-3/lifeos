/**
 * 工具正文按需下发：端到端契约（Task 0044 · P1）。
 *
 * 三条必须证明的事：
 *  ① `?deferToolPayload=1` 真的省了字节，且**折叠行要读的字段还在**；
 *  ② **跑着的工具不裁**（结果到了要有正文可显示）；
 *  ③ 按需取回的端点能把全文拿回来。
 *
 * 用真实家目录的**只读副本**起实例（`testing.md` 2.1：写只入临时家目录）。
 * 这里更严格：连临时家目录都不写，直接对**正在运行的实例**发只读请求 ——
 * 因为它读的是用户真实的会话文件，而本用例只 GET。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

/*
 * 默认 **43134**（任务的开发实例），不是 43120（用户正在用的实例）。
 *
 * 为什么必须区分：`pnpm test` 会跑这个文件，而 43120 上跑的可能是**合并前的旧代码** ——
 * 那样它会因为"旧后端没有这个参数"而红，看起来像新代码坏了（实测：5 条假红）。
 * 用户实例是**只读的既成事实**，不能当被测对象（`specs/code/testing/testing.md` 2.1）。
 */
const BASE = process.env.APP_URL ?? "http://127.0.0.1:43134";
/** 用户报的那个会话（4383 条 / 18.5 MB / 工具占 93.6%）。 */
const SID = process.env.SESSION_ID ?? "01a22ab7-b108-760b-9109-0510914a346c";
const AGENT = process.env.AGENT_ID ?? "coder";

/** 这个会话在某些机器上不存在时跳过（不把"没有夹具"当成"功能坏了"）。 */
async function sessionExists() {
  const res = await fetch(`${BASE}/api/agents/${AGENT}/projects/lifeos/sessions`).catch(() => undefined);
  if (res === undefined || !res.ok) return false;
  const body = await res.json();
  return (body.items ?? []).some((row) => row.sessionId === SID);
}

const available = await sessionExists();

test("会话不存在时跳过（不把缺夹具当成坏功能）", { skip: available ? "会话在，照常跑" : "本机没有这个会话" }, () => {});

test("deferToolPayload 真的省了字节（≥40%）", { skip: !available }, async () => {
  const plain = await (await fetch(`${BASE}/api/agents/${AGENT}/sessions/${SID}?tail=200&deferThinking=1`)).text();
  const slim = await (await fetch(`${BASE}/api/agents/${AGENT}/sessions/${SID}?tail=200&deferThinking=1&deferToolPayload=1`)).text();
  const ratio = slim.length / plain.length;
  console.log(`  原始 ${Math.round(plain.length / 1024)} KB → 裁剪 ${Math.round(slim.length / 1024)} KB（${Math.round((1 - ratio) * 100)}%）`);
  assert.ok(ratio < 0.6, `裁剪后应小于 60%：${Math.round(ratio * 100)}%`);
});

test("裁掉的块必须带 resultLength（否则前端把已完成判成未完成）", { skip: !available }, async () => {
  const body = await (await fetch(`${BASE}/api/agents/${AGENT}/sessions/${SID}?tail=200&deferThinking=1&deferToolPayload=1`)).json();
  let deferred = 0;
  for (const message of body.messages ?? []) {
    for (const block of message.blocks ?? []) {
      if (block.type !== "toolCall" || block.resultDeferred !== true) continue;
      deferred += 1;
      assert.equal(typeof block.resultLength, "number", `${block.name} 裁了却没有 resultLength`);
      assert.equal(block.result, undefined, `${block.name} 说裁了但正文还在`);
      assert.equal(block.argumentsDeferred, true, `${block.name} 的结果裁了但 arguments 没标`);
    }
  }
  console.log(`  已裁剪的工具块：${deferred} 个`);
  assert.ok(deferred > 0, "这个会话里应该有可裁的工具块（否则这条断言等于没测）");
});

test("折叠行要读的字段一个都没丢", { skip: !available }, async () => {
  const body = await (await fetch(`${BASE}/api/agents/${AGENT}/sessions/${SID}?tail=200&deferThinking=1&deferToolPayload=1`)).json();
  for (const message of body.messages ?? []) {
    for (const block of message.blocks ?? []) {
      if (block.type !== "toolCall") continue;
      /* 折叠行要的：name（显示哪个工具）、isError（成功/失败配色）、id（按需取回的键） */
      assert.equal(typeof block.name, "string", "name 丢了");
      assert.equal(typeof block.id, "string", "id 丢了（取不回来）");
      assert.ok(block.isError === undefined || typeof block.isError === "boolean", "isError 类型变了");
      /* arguments 必须是对象（哪怕是空的）——argPreview 会读它 */
      assert.equal(typeof block.arguments, "object", `${block.name} 的 arguments 不是对象`);
      assert.notEqual(block.arguments, null, `${block.name} 的 arguments 是 null`);
    }
  }
});

test("跑着的工具不裁（有 running 的块必须保留正文）", { skip: !available }, async () => {
  const body = await (await fetch(`${BASE}/api/agents/${AGENT}/sessions/${SID}?tail=200&deferThinking=1&deferToolPayload=1`)).json();
  for (const message of body.messages ?? []) {
    for (const block of message.blocks ?? []) {
      if (block.type !== "toolCall" || block.running !== true) continue;
      assert.equal(block.resultDeferred, undefined, `${block.name} 正在跑却被裁了正文`);
      assert.equal(block.argumentsDeferred, undefined, `${block.name} 正在跑却被裁了参数`);
    }
  }
});

test("按需取回：能拿回完整 arguments 与 result", { skip: !available }, async () => {
  const body = await (await fetch(`${BASE}/api/agents/${AGENT}/sessions/${SID}?tail=200&deferThinking=1&deferToolPayload=1`)).json();
  let target;
  for (const message of body.messages ?? []) {
    for (const block of message.blocks ?? []) {
      if (block.type === "toolCall" && block.resultDeferred === true && message.id !== undefined) {
        target = { entryId: message.id, callId: block.id, name: block.name, resultLength: block.resultLength };
        break;
      }
    }
    if (target !== undefined) break;
  }
  assert.notEqual(target, undefined, "找不到可取的样本");
  const res = await fetch(`${BASE}/api/agents/${AGENT}/sessions/${SID}/entries/${target.entryId}/tool/${target.callId}`);
  assert.equal(res.status, 200, `取回失败：${res.status}`);
  const got = await res.json();
  assert.equal(got.callId, target.callId);
  assert.equal(typeof got.arguments, "object");
  assert.equal(typeof got.result, "string", "没有 result");
  assert.equal(got.result.length, target.resultLength, `result 长度对不上：${got.result.length} vs ${target.resultLength}`);
  console.log(`  取回 ${target.name}：arguments ${Object.keys(got.arguments).length} 个字段，result ${got.result.length} 字符`);
});

test("取回的错误路径：entry 不存在 → 404 entry_not_found", { skip: !available }, async () => {
  const res = await fetch(`${BASE}/api/agents/${AGENT}/sessions/${SID}/entries/不存在的entry/tool/xxx`);
  assert.equal(res.status, 404);
  const body = await res.json();
  assert.equal(body.error.code, "entry_not_found");
});

test("取回的错误路径：entry 在但没有这个 callId → 404 tool_call_not_found", { skip: !available }, async () => {
  const body = await (await fetch(`${BASE}/api/agents/${AGENT}/sessions/${SID}?tail=5&deferThinking=1`)).json();
  const entryId = (body.messages ?? []).find((m) => m.id !== undefined)?.id;
  assert.notEqual(entryId, undefined, "找不到 entry");
  const res = await fetch(`${BASE}/api/agents/${AGENT}/sessions/${SID}/entries/${entryId}/tool/绝对不存在的callId`);
  assert.equal(res.status, 404);
  const got = await res.json();
  /* 两种 404 必须是不同的 code：前端要能分别说清"记录不在了"与"这条记录里没这个调用" */
  assert.equal(got.error.code, "tool_call_not_found");
});

test("不带 deferToolPayload 时正文原样返回（别的消费者不该被动瘦身）", { skip: !available }, async () => {
  const body = await (await fetch(`${BASE}/api/agents/${AGENT}/sessions/${SID}?tail=20&deferThinking=1`)).json();
  let withResult = 0;
  for (const message of body.messages ?? []) {
    for (const block of message.blocks ?? []) {
      if (block.type !== "toolCall") continue;
      assert.equal(block.resultDeferred, undefined, "没请求裁剪却裁了");
      if (typeof block.result === "string" && block.result.length > 0) withResult += 1;
    }
  }
  assert.ok(withResult > 0, "默认路径应该有完整 result（否则下面那条等于没测）");
});
