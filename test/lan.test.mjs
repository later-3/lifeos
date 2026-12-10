// `GET /api/lan`：本机局域网地址（设置页「复制链接」用）。
//
// 判据是**形状 + 语义**，不是"等于某个具体 IP"（那样只能在某台机器上绿）：
// 每条元素必须是 IPv4 字面量、不能是回环；空数组是正常结果（没连 Wi-Fi）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { start } from "./server-harness.mjs";
import { lanAddresses } from "../src/lan.ts";

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

test("GET /api/lan 返回 {items: string[]}，每条是 IPv4 且不是回环", async () => {
  const { server, base } = await start();
  try {
    const response = await fetch(`${base}/api/lan`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.ok(Array.isArray(body.items), "items 必须是数组");
    for (const item of body.items) {
      assert.equal(typeof item, "string");
      assert.match(item, IPV4, `不是 IPv4 字面量：${item}`);
      assert.notEqual(item, "127.0.0.1", "回环地址不该出现在局域网列表里");
      assert.equal(item.startsWith("127."), false, `回环段不该出现：${item}`);
    }
  } finally { server.close(); }
});

test("lanAddresses() 与路由同源：路由返回的就是这个函数的结果", async () => {
  const { server, base } = await start();
  try {
    const body = await (await fetch(`${base}/api/lan`)).json();
    assert.deepEqual(body.items, lanAddresses(), "路由只是把同一份实现包一层（不复制第二份）");
  } finally { server.close(); }
});
