/**
 * 图片取回端点的**扫描成本契约**（Task 0054）。
 *
 * 旧行为：`GET /api/attachment` 每个请求都先 `referencedImagePaths(home)` ——
 * 真实家目录 321 个会话文件 / 695 MB / 2.98 s，6 个并发 = 15.9–21.2 s，
 * 把浏览器同源 6 条连接占满，会话/列表请求排队 → 前端 15 s「加载超时」（用户 2026-12-08 截图）。
 *
 * 这一组从**真实 HTTP 路径**上锁三条：
 *   ① 根内的图：一次扫描都不发生（家目录就是根，用户附件/证据图都在这儿）；
 *   ② 越界的图：先 403，被会话引用之后 200（放行语义不变）；
 *   ③ 第二次请求：文件没变 → 零字节读取（增量，不再是全库重扫）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { start } from "./server-harness.mjs";
import { clearReferenceCache, referenceScanStats } from "../src/attachment-references.ts";
import { resetThumbnailStats, thumbnailStats } from "../src/attachment-serve.ts";
import { deflateSync } from "node:zlib";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** 该家目录下第一个 Agent × project 的 sessions 目录（不假设 agent id）。 */
async function sessionsDirOf(home) {
  const agents = await readdir(join(home, "agents"), { withFileTypes: true });
  const agent = agents.find((entry) => entry.isDirectory());
  assert.ok(agent !== undefined, "家目录里应该至少有一个 Agent");
  const projects = await readdir(join(home, "agents", agent.name, "projects"), { withFileTypes: true });
  const project = projects.find((entry) => entry.isDirectory());
  assert.ok(project !== undefined, "该 Agent 应该至少有一个项目");
  const dir = join(home, "agents", agent.name, "projects", project.name, "sessions");
  await mkdir(dir, { recursive: true });
  return dir;
}

test("端点：家目录内的图 → 200，且**一次全库扫描都不发生**", async () => {
  const { server, base, home } = await start();
  try {
    clearReferenceCache();
    const image = join(home, "attachments", "aa", "x.png");
    await mkdir(dirname(image), { recursive: true });
    await writeFile(image, PNG);

    const response = await fetch(`${base}/api/attachment?path=${encodeURIComponent(image)}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "image/png");
    assert.equal(referenceScanStats().scans, 0, "根内路径自足：不该为它扫会话");
  } finally { server.close(); }
});

test("端点：越界图片 → 先 403；被会话引用后 200；再请求零字节（增量生效）", async () => {
  const { server, base, home } = await start();
  try {
    clearReferenceCache();
    const outside = await mkdtemp(join(tmpdir(), "lifeos-outside-"));
    const image = join(outside, "shot.png");
    await writeFile(image, PNG);
    const url = `${base}/api/attachment?path=${encodeURIComponent(image)}`;

    const denied = await fetch(url);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).error.code, "path_not_allowed");
    assert.equal(referenceScanStats().scans, 1, "越界路径才需要引用集合");

    const sessions = await sessionsDirOf(home);
    const entry = {
      type: "message",
      message: { role: "toolResult", content: [{ type: "text", text: `screenshot ${image} 1x1 1KB` }] },
    };
    await writeFile(join(sessions, "ref.jsonl"), `${JSON.stringify(entry)}\n`);

    const allowed = await fetch(url);
    assert.equal(allowed.status, 200, "被引用过的越界图仍然放行（旧行为不退化）");

    const before = referenceScanStats().last.bytesRead;
    assert.ok(before > 0, "新增的会话文件要被读到一次");
    const again = await fetch(url);
    assert.equal(again.status, 200);
    assert.equal(referenceScanStats().last.bytesRead, 0, "文件没变：零字节读取");
    assert.equal(referenceScanStats().last.fullReads, 0);
    assert.equal(referenceScanStats().last.tailReads, 0);
  } finally { server.close(); }
});

// ── 条件请求 / 缓存分级 / 缩略图（Task 0001）──────────────────────────────────

/** 1200×900 棋盘 PNG（100px 块）：测试用大图源，不依赖外部文件与 sips 生成。 */
function pngOf(width, height) {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  const crc = (buffer) => {
    let c = 0xffffffff;
    for (const byte of buffer) c = table[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(8 + data.length + 4);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, "ascii");
    data.copy(out, 8);
    out.writeUInt32BE(crc(Buffer.concat([Buffer.from(type, "ascii"), data])), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc(height * (1 + width * 3));
  for (let y = 0; y < height; y++) {
    const row = y * (1 + width * 3);
    for (let x = 0; x < width; x++) {
      const i = row + 1 + x * 3;
      const dark = (Math.floor(x / 100) + Math.floor(y / 100)) % 2 === 0;
      raw[i] = dark ? 50 : 220;
      raw[i + 1] = dark ? 80 : 230;
      raw[i + 2] = dark ? 120 : 240;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 6 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const BIG_PNG = pngOf(1200, 900);
const HASH32 = "0123456789abcdef0123456789abcdef";

async function writeImage(path, bytes) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, bytes);
  return path;
}

/** 内容寻址附件的标准落盘位置：`<home>/attachments/<2hex>/<32hex>.<ext>`。 */
function attachmentFileOf(home, shard = "aa", ext = "png") {
  return join(home, "attachments", shard, `${HASH32}.${ext}`);
}

test("条件 GET：匹配 If-None-Match → 304 无 body；ETag/Cache-Control 不变；不匹配仍 200", async () => {
  const { server, base, home } = await start();
  try {
    const image = await writeImage(attachmentFileOf(home), BIG_PNG);
    const url = `${base}/api/attachment?path=${encodeURIComponent(image)}`;
    const first = await fetch(url);
    assert.equal(first.status, 200);
    const etag = first.headers.get("etag");
    const cache = first.headers.get("cache-control");
    assert.equal(cache, "private, max-age=31536000, immutable");
    assert.equal((await first.arrayBuffer()).byteLength, BIG_PNG.length);

    const conditional = await fetch(url, { headers: { "If-None-Match": etag } });
    assert.equal(conditional.status, 304);
    assert.equal(conditional.headers.get("etag"), etag, "304 必须带同一 ETag");
    assert.equal(conditional.headers.get("cache-control"), cache);
    assert.equal((await conditional.arrayBuffer()).byteLength, 0, "304 无 body");

    const weak = await fetch(url, { headers: { "If-None-Match": `W/${etag}` } });
    assert.equal(weak.status, 304, "弱比较（浏览器可能发 W/）");

    const miss = await fetch(url, { headers: { "If-None-Match": '"nope"' } });
    assert.equal(miss.status, 200);
    assert.equal((await miss.arrayBuffer()).byteLength, BIG_PNG.length);
  } finally { server.close(); }
});

test("缓存分级：普通路径仍是 must-revalidate，且同样支持 304", async () => {
  const { server, base, home } = await start();
  try {
    const image = await writeImage(join(home, "shots", "photo.png"), BIG_PNG);
    const url = `${base}/api/attachment?path=${encodeURIComponent(image)}`;
    const first = await fetch(url);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("cache-control"), "private, max-age=0, must-revalidate");
    const etag = first.headers.get("etag");
    const again = await fetch(url, { headers: { "If-None-Match": etag } });
    assert.equal(again.status, 304);
    assert.equal((await again.arrayBuffer()).byteLength, 0);
  } finally { server.close(); }
});

test("缩略图：?w=320 缩到 320 宽、写磁盘缓存、第二次不跑 sips、ETag 独立可 304", async () => {
  const { server, base, home } = await start();
  try {
    const image = await writeImage(attachmentFileOf(home), BIG_PNG);
    const url = `${base}/api/attachment?path=${encodeURIComponent(image)}&w=320`;
    resetThumbnailStats();

    const first = await fetch(url);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get("content-type"), "image/png");
    const thumb = Buffer.from(await first.arrayBuffer());
    assert.equal(thumb.readUInt32BE(16), 320, "PNG IHDR 宽度必须是 320");
    assert.ok(thumb.length < BIG_PNG.length);
    assert.equal(thumbnailStats().generated, 1);

    const cacheDir = join(home, "cache", "attachments");
    const cached = (await readdir(cacheDir)).filter((name) => name.endsWith(".png"));
    assert.equal(cached.length, 1, "缩略图落磁盘缓存（一个 key 一份）");
    assert.ok((await stat(join(home, "cache", "AGENTS.md"))).isFile(), "运行目录有说明文件（协议 §5.2）");
    assert.ok((await stat(join(cacheDir, "AGENTS.md"))).isFile());

    const second = await fetch(url);
    assert.equal(second.status, 200);
    assert.equal((await second.arrayBuffer()).byteLength, thumb.length);
    assert.equal(thumbnailStats().generated, 1, "第二次命中磁盘缓存：不再跑 sips");
    assert.equal(thumbnailStats().hits, 1);

    const etag = first.headers.get("etag");
    assert.ok(etag !== null && etag !== "", "缩略图有自己的 ETag");
    const conditional = await fetch(url, { headers: { "If-None-Match": etag } });
    assert.equal(conditional.status, 304);
    assert.equal((await conditional.arrayBuffer()).byteLength, 0);
  } finally { server.close(); }
});

test("缩略图回退：白名单外的 w / 非内容寻址路径 / 非 png-jpg 都回原图并带 X-Thumb", async () => {
  const { server, base, home } = await start();
  try {
    const addressed = await writeImage(attachmentFileOf(home), BIG_PNG);
    const invalid = await fetch(`${base}/api/attachment?path=${encodeURIComponent(addressed)}&w=999`);
    assert.equal(invalid.status, 200);
    assert.equal(invalid.headers.get("x-thumb"), "invalid");
    assert.equal((await invalid.arrayBuffer()).byteLength, BIG_PNG.length, "回原图");

    const plain = await writeImage(join(home, "shots", "photo.png"), BIG_PNG);
    const unsupportedPath = await fetch(`${base}/api/attachment?path=${encodeURIComponent(plain)}&w=320`);
    assert.equal(unsupportedPath.status, 200);
    assert.equal(unsupportedPath.headers.get("x-thumb"), "unsupported");
    assert.equal((await unsupportedPath.arrayBuffer()).byteLength, BIG_PNG.length);

    const webp = await writeImage(attachmentFileOf(home, "bb", "webp"), BIG_PNG);
    const unsupportedFormat = await fetch(`${base}/api/attachment?path=${encodeURIComponent(webp)}&w=320`);
    assert.equal(unsupportedFormat.status, 200);
    assert.equal(unsupportedFormat.headers.get("x-thumb"), "unsupported");
    assert.equal(unsupportedFormat.headers.get("content-type"), "image/webp", "格式沿用源扩展名，不做转码");
  } finally { server.close(); }
});

test("缩略图单飞：同一 key 并发 4 次只生成一次", async () => {
  const { server, base, home } = await start();
  try {
    const image = await writeImage(attachmentFileOf(home), BIG_PNG);
    const url = `${base}/api/attachment?path=${encodeURIComponent(image)}&w=640`;
    resetThumbnailStats();
    const responses = await Promise.all([fetch(url), fetch(url), fetch(url), fetch(url)]);
    for (const response of responses) {
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("content-type"), "image/png");
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(bytes.readUInt32BE(16), 640);
    }
    assert.equal(thumbnailStats().generated, 1, "并发请求共享一次 sips");
  } finally { server.close(); }
});
