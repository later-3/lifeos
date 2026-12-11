import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyPanelError } from "../frontend/src/views/panel-error.ts";

test("chunk 加载失败（网络）归为 network", () => {
  assert.equal(classifyPanelError(new TypeError("Failed to fetch dynamically imported module: /assets/x.js")), "network");
  assert.equal(classifyPanelError(new Error("Importing a module script failed.")), "network");
  assert.equal(classifyPanelError(Object.assign(new Error("x"), { name: "ChunkLoadError" })), "network");
});

test("渲染/数据错误归为 render（不许说成网络问题）", () => {
  assert.equal(classifyPanelError(new TypeError("Cannot read properties of null (reading 'replace')")), "render");
  assert.equal(classifyPanelError(new Error("Minified React error #31")), "render");
  assert.equal(classifyPanelError(undefined), "render");
});
