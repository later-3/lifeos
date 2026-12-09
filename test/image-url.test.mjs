// 图片 URL 的两条纯规则（Task 0007）：重试 cache-bust / 保存文件名。
// 组件只调用它们，判定全在这里（frontend 2.13）。
import { test } from "node:test";
import assert from "node:assert/strict";
import { RETRY_PARAM, THUMB_WIDTHS, retrySrcOf, fileNameOf, thumbUrlOf } from "../frontend/src/design/image-url.ts";

/* ── 重试 ──────────────────────────────────────────────────────────── */

test("重试 URL：正常请求（retry=0）一个字节都不改", () => {
  assert.equal(retrySrcOf("/api/attachment?path=%2Ftmp%2Fa.png", 0), "/api/attachment?path=%2Ftmp%2Fa.png");
  assert.equal(retrySrcOf("/static/a.png", 0), "/static/a.png");
});

test("重试 URL：追加 retry=N，已有查询串时用 &", () => {
  assert.equal(retrySrcOf("/api/attachment?path=%2Ftmp%2Fa.png", 3), `/api/attachment?path=%2Ftmp%2Fa.png&${RETRY_PARAM}=3`);
  assert.equal(retrySrcOf("/static/a.png", 1), `/static/a.png?${RETRY_PARAM}=1`);
});

test("重试 URL：data / blob URI 不加参数（它们不经过 HTTP 缓存，加了就坏）", () => {
  const data = "data:image/png;base64,AAAA";
  assert.equal(retrySrcOf(data, 2), data);
  assert.equal(retrySrcOf("blob:http://localhost/8f3f", 2), "blob:http://localhost/8f3f");
});

/* ── 保存文件名 ────────────────────────────────────────────────────── */

test("保存文件名：附件接口取 path 的 basename（不是 URL 的 pathname）", () => {
  // pathname 恒为 /api/attachment —— 拿它当文件名，所有图会存成同一个名字互相覆盖
  assert.equal(fileNameOf("/api/attachment?path=%2Ftmp%2Fshot-3.png", "工具图"), "shot-3.png");
  assert.equal(fileNameOf("/api/attachment?path=%2FUsers%2Fme%2Fa%20b.jpeg"), "a b.jpeg");
});

test("保存文件名：普通静态路径取最后一段", () => {
  assert.equal(fileNameOf("/static/media/shot-1.webp"), "shot-1.webp");
  assert.equal(fileNameOf("https://example.com/x/y/z.gif"), "z.gif");
});

test("保存文件名：老会话的 data URI 没有路径 → 用 alt，扩展名按 MIME 补", () => {
  assert.equal(fileNameOf("data:image/jpeg;base64,AAAA", "用户发送的图片"), "用户发送的图片.jpg");
  assert.equal(fileNameOf("data:image/webp;base64,AAAA", ""), "图片.webp");
});

test("保存文件名：没有扩展名时补 .png；非法字符被替换", () => {
  assert.equal(fileNameOf("/api/attachment?path=%2Ftmp%2Fnoext"), "noext.png");
  assert.equal(fileNameOf("/api/attachment?path=%2Ftmp%2Fa%3Fb%2Ac.png"), "a-b-c.png");
  // alt 里的斜杠/冒号不能进文件名（文件系统不接受）
  assert.equal(fileNameOf("", "a/b:c"), "a-b-c.png");
});

test("保存文件名：空输入不产出 'undefined.png'", () => {
  assert.equal(fileNameOf(""), "图片.png");
});

/* ── 缩略图（Task 0007 · P4）─────────────────────────────────────────── */

test("缩略图 URL：附件接口追加 w（白名单与后端 THUMBNAIL_WIDTHS 同值）", () => {
  const src = "/api/attachment?path=%2Fhome%2Fme%2Fattachments%2Fab%2F" + "a".repeat(32) + ".png";
  assert.equal(thumbUrlOf(src, 320), `${src}&w=320`);
  assert.equal(thumbUrlOf(src, 160), `${src}&w=160`);
  assert.equal(thumbUrlOf(src, 640), `${src}&w=640`);
  assert.deepEqual([...THUMB_WIDTHS], [160, 320, 640]);
});

test("缩略图 URL：已有 w 时替换（不叠加两个）", () => {
  const src = "/api/attachment?path=%2Fa.png&w=160";
  assert.equal(thumbUrlOf(src, 320), "/api/attachment?path=%2Fa.png&w=320");
});

test("缩略图 URL：只动附件接口，其他 URL 一个字节都不改", () => {
  for (const src of [
    "data:image/png;base64,AAAA",
    "blob:http://localhost/8f3f",
    "https://example.com/x.png",
    "/static/media/a.webp",
    "/api/attachment",                       // 缺 path：不是附件取图
    "/api/attachments.ts",                   // 只是前缀相同
  ]) {
    assert.equal(thumbUrlOf(src, 320), src, src.slice(0, 30));
  }
});

test("缩略图 URL 与重试 URL 叠加：w 先、retry 后，两者都在", () => {
  const src = "/api/attachment?path=%2Fa.png";
  const both = retrySrcOf(thumbUrlOf(src, 160), 2);
  assert.equal(both, "/api/attachment?path=%2Fa.png&w=160&retry=2");
});
