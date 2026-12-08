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
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { start } from "./server-harness.mjs";
import { clearReferenceCache, referenceScanStats } from "../src/attachment-references.ts";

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
