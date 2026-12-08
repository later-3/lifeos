/**
 * 会话引用集合的**增量与去重**（Task 0054）。
 *
 * 这一组锁的是"把每个图片请求的全库扫描变成一次索引"：
 *   · 没变的文件**一个字节都不读**；
 *   · 追加了内容的文件**只读新增字节**；
 *   · 被替换/变小/同尺寸改写的文件**整读一次**（前缀不可信）；
 *   · 并发调用**只真扫一次**（旧实现 6 个并发 = 6 × 2.98 s → 21 s）。
 *
 * 为什么断言读量而不是耗时：耗时随机器与缓存波动，读量是确定的行为契约。
 * `referenceScanStats()` 是只读诊断（真实执行次数 + 最近一次读了多少字节），
 * 与 `clearReferenceCache()` 一样只给测试与排障用。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, appendFile, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearReferenceCache, referenceScanStats, referencedImagePaths } from "../src/attachment-references.ts";

/** 一条"工具结果带图片引用行"的会话条目（与 Pi 落盘形态一致：message.content 文本块）。 */
function refLine(text) {
  return `${JSON.stringify({ type: "message", message: { role: "toolResult", content: [{ type: "text", text }] } })}\n`;
}

async function fixture(initial) {
  clearReferenceCache();
  const home = await mkdtemp(join(tmpdir(), "lifeos-refs-"));
  const sessions = join(home, "agents", "a1", "projects", "p1", "sessions");
  await mkdir(sessions, { recursive: true });
  const file = join(sessions, "s1.jsonl");
  await writeFile(file, initial);
  return { home, file };
}

test("引用集合：两种引用行（screenshot / 图片）都认，首次全读一次", async () => {
  const { home } = await fixture(
    refLine("screenshot /tmp/shot-1.png 1280x800 42KB") + refLine("图片 /tmp/shot-2.jpg 10KB"),
  );
  const paths = await referencedImagePaths(home);
  assert.deepEqual([...paths].sort(), ["/tmp/shot-1.png", "/tmp/shot-2.jpg"]);
  const stats = referenceScanStats();
  assert.equal(stats.scans, 1);
  assert.equal(stats.last.fullReads, 1);
  assert.equal(stats.last.tailReads, 0);
  assert.ok(stats.last.bytesRead > 0);
});

test("引用集合：文件未变 → 第二次一个字节都不读（这是 6 并发不再叠加的关键）", async () => {
  const { home } = await fixture(refLine("screenshot /tmp/a.png 1x1 1KB"));
  await referencedImagePaths(home);
  const before = referenceScanStats().scans;
  const paths = await referencedImagePaths(home);
  const stats = referenceScanStats();
  assert.equal(stats.scans, before + 1, "仍然算一次扫描（要 stat 检查变化）");
  assert.equal(stats.last.fullReads, 0, "没有文件被整读");
  assert.equal(stats.last.tailReads, 0, "也没有文件被续读");
  assert.equal(stats.last.bytesRead, 0, "零字节");
  assert.deepEqual([...paths], ["/tmp/a.png"], "结论不变");
});

test("引用集合：追加内容 → 只读新增字节，新引用立刻可见、旧引用不丢", async () => {
  const { home, file } = await fixture(refLine("screenshot /tmp/a.png 1x1 1KB"));
  await referencedImagePaths(home);
  const added = refLine("screenshot /tmp/b.png 1x1 1KB");
  await appendFile(file, added);
  const paths = await referencedImagePaths(home);
  const stats = referenceScanStats();
  assert.equal(stats.last.tailReads, 1, "续读而不是全读");
  assert.equal(stats.last.fullReads, 0);
  assert.equal(stats.last.bytesRead, Buffer.byteLength(added), "只读了新增的那条");
  assert.deepEqual([...paths].sort(), ["/tmp/a.png", "/tmp/b.png"]);
});

test("引用集合：末尾半行（还没换行）不解析；补上换行后解析且只算一次", async () => {
  const { home, file } = await fixture(refLine("screenshot /tmp/a.png 1x1 1KB"));
  await referencedImagePaths(home);

  const partial = JSON.stringify({
    type: "message",
    message: { role: "toolResult", content: [{ type: "text", text: "screenshot /tmp/half.png 1x1 1KB" }] },
  });
  await appendFile(file, partial);                       // 写到一半（Pi 正在追加的瞬间）
  const during = await referencedImagePaths(home);
  assert.deepEqual([...during], ["/tmp/a.png"], "半行不算引用");

  await appendFile(file, "\n");
  const after = await referencedImagePaths(home);
  assert.deepEqual([...after].sort(), ["/tmp/a.png", "/tmp/half.png"], "补全后算引用");
});

test("引用集合：同尺寸改写（内容换了但长度不变）→ 整读一次，旧引用消失", async () => {
  const before = refLine("screenshot /tmp/a.png 1x1 1KB");
  const sameLength = refLine("screenshot /tmp/b.png 1x1 1KB"); // 路径等长
  assert.equal(before.length, sameLength.length, "夹具前提：两次内容等长");
  const { home, file } = await fixture(before);
  await referencedImagePaths(home);

  await writeFile(file, sameLength);                     // 尺寸不变、mtime 变 → 必须整读
  const paths = await referencedImagePaths(home);
  assert.deepEqual([...paths], ["/tmp/b.png"]);
  assert.equal(referenceScanStats().last.fullReads, 1, "同尺寸改写不能被当成「没变」");
});

test("引用集合：文件被截断 → 整读，旧引用不再生效", async () => {
  const { home, file } = await fixture(refLine("screenshot /tmp/a.png 1x1 1KB"));
  await referencedImagePaths(home);
  await truncate(file, 0);
  const paths = await referencedImagePaths(home);
  assert.deepEqual([...paths], []);
  assert.equal(referenceScanStats().last.fullReads, 1);
});

test("引用集合：文件被删除 → 它的引用随之消失（不留死放行）", async () => {
  const { home, file } = await fixture(refLine("screenshot /tmp/a.png 1x1 1KB"));
  await referencedImagePaths(home);
  const { rm } = await import("node:fs/promises");
  await rm(file);
  const paths = await referencedImagePaths(home);
  assert.deepEqual([...paths], []);
});

test("引用集合：并发调用共享同一次扫描（6 个请求只付一次成本）", async () => {
  const { home } = await fixture(refLine("screenshot /tmp/a.png 1x1 1KB"));
  const before = referenceScanStats().scans;
  const all = await Promise.all(Array.from({ length: 6 }, () => referencedImagePaths(home)));
  assert.equal(referenceScanStats().scans - before, 1, "6 个并发 = 1 次真实扫描");
  for (const paths of all) assert.deepEqual([...paths], ["/tmp/a.png"], "每个调用都拿到同一份结果");
});
