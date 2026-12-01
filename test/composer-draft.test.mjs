/**
 * 草稿存取契约（Task 0043）。
 *
 * 覆盖三件事：
 *  ① 键前缀稳定 —— App 的"退回草稿态"与 Composer 用的是同一个键，前缀是它们之间唯一的约定；
 *  ② 空串 = 删除键（不是存空串）—— "清空过的草稿"与"从没写过"必须在存储里可区分；
 *  ③ `undefined` 归属（还没选项目）什么都不读不写 —— 不能把草稿写到 `lifeos.draft.undefined`。
 *
 * 用内存版 `localStorage` 替身：这些是纯存取，不需要真浏览器。
 */
import { test } from "node:test";
import assert from "node:assert/strict";

/** 最小 localStorage 替身（只实现用到的四个方法）。 */
class MemoryStorage {
  constructor() { this.map = new Map(); }
  getItem(key) { return this.map.has(key) ? this.map.get(key) : null; }
  setItem(key, value) { this.map.set(key, String(value)); }
  removeItem(key) { this.map.delete(key); }
  get length() { return this.map.size; }
}

const storage = new MemoryStorage();
globalThis.localStorage = storage;

const { DRAFT_PREFIX, readDraft, writeDraft } = await import("../frontend/src/api/composer-draft.ts");

test("键前缀是 lifeos.draft.（App 与 Composer 之间唯一的约定）", () => {
  assert.equal(DRAFT_PREFIX, "lifeos.draft.");
});

test("写入后能读回同一个值", () => {
  writeDraft("coder/proj", "第一行\n第二行");
  assert.equal(readDraft("coder/proj"), "第一行\n第二行");
  assert.equal(storage.getItem("lifeos.draft.coder/proj"), "第一行\n第二行");
});

test("写空串 = 删掉这个键（不是存一个空串）", () => {
  writeDraft("s1", "有内容");
  assert.equal(storage.getItem("lifeos.draft.s1"), "有内容");
  writeDraft("s1", "");
  assert.equal(storage.getItem("lifeos.draft.s1"), null, "空串必须删键");
  assert.equal(readDraft("s1"), "", "读回来仍是空串");
});

test("不同归属互不干扰（按会话/草稿键隔离）", () => {
  writeDraft("s1", "会话一的");
  writeDraft("s2", "会话二的");
  assert.equal(readDraft("s1"), "会话一的");
  assert.equal(readDraft("s2"), "会话二的");
  storage.removeItem("lifeos.draft.s1");
  storage.removeItem("lifeos.draft.s2");
});

test("归属为 undefined 时不读不写（不能写出 lifeos.draft.undefined）", () => {
  // 只看"有没有多出那个键"，不看 map 大小（前面的用例会留下自己的键）
  const before = storage.map.size;
  writeDraft(undefined, "不该被写进去");
  assert.equal(storage.map.has("lifeos.draft.undefined"), false, "不该产生 lifeos.draft.undefined");
  assert.equal(storage.map.size, before, "不该产生任何新键");
  assert.equal(readDraft(undefined), "");
});

test("没有写过的归属读到空串（不是 null、不是抛错）", () => {
  assert.equal(readDraft("never-written"), "");
});

test("localStorage 抛错时读写都降级为空（隐私模式下不崩）", () => {
  const broken = {
    getItem() { throw new Error("SecurityError"); },
    setItem() { throw new Error("SecurityError"); },
    removeItem() { throw new Error("SecurityError"); },
  };
  const saved = globalThis.localStorage;
  globalThis.localStorage = broken;
  try {
    assert.equal(readDraft("s1"), "");
    writeDraft("s1", "写不进去也不崩");
    writeDraft("s1", "");
  } finally {
    globalThis.localStorage = saved;
  }
});
