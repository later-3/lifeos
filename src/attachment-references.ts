// 会话引用过的图片路径集合（Task 0016 · P3 修正；Task 0054 改成增量）。
//
// ## 为什么需要
//
// 引用化之后，前端按 `/api/attachment?path=…` 取图。但取回端点必须判"这条路径允不允许被读"。
// 只按 `readRoots()`（家目录 + 文件浏览器注册根）判会**误杀一大片**：
//
// 实测（用户真实家目录，1702 条消息的会话）：73 张工具图里 **0 张**在已注册根内 ——
// 它们来自 `/tmp/map3d.png`、绑定项目里的 `data/s2_recent.jpg`，
// 都是工具 `read` 读过的真实文件。结果界面上一堆碎图（403）。
//
// 判据不是"放宽成任意路径"（那等于给任意文件开只读通道），而是
// **"这条路径确实被某个会话的引用行提到过"** —— 数据本来就在用户自己的会话里。
//
// ## 为什么收集是"全局"的
//
// 会话可能被归档、被封进别的 Agent；按单个会话收集会让"换个 Agent 打开同一张图"失效。
// 而扫描现在**按文件增量**（见下方 `index`），未变化的文件零读。
//
// ## 为什么必须增量（Task 0054 · 用户报告的"加载超时"）
//
// 旧实现每次调用都把**全部会话文件**读一遍：真实家目录 321 个文件 / 695 MB → **2.98 s**，
// 而且只要有任何会话在写（跑一轮、新建会话），"文件数 + 最新 mtime"签名就失效 → 下次仍是全读。
// 端点又在每个 `/api/attachment` 里**无条件**调用它并**没有并发去重**：
// 一屏 6 张图 = 6 次全扫 = 15.9–21.2 s（实测），把浏览器同源 6 条连接占满，
// 会话详情与 `/groups` 只能排队 → 前端 15 s 闸报「加载超时」。
//
// 现在三件事分工：
//   ① **不需要就不算**（`attachment-serve.ts` 的 `needsReferencedSet`：根内的图直接放行）；
//   ② **变了才读**：per-file 指纹（ino/size/mtime）+ 只增长的文件从上次偏移续读；
//   ③ **并发只算一次**：同 home 的并发调用共享同一个在飞 Promise。
//
// 参考（A 级）：pi-web `later-3/pi-web @ 7e9d663a`（main，2026-11-26）`lib/session-list-scanner.ts`：
// `:37-40` `Fingerprint { size, mtimeMs }`、`:147-165` 指纹命中不读 / 只对"变大"的文件续读、
// `:396-447` 续读用 inode + 头部样本校验、`:1-14` 头注记录了指纹的已知盲区（同尺寸原地改写）。
// 我们借"指纹增量 + 续读"，不借它的落盘索引与哈希校验（会话是 append-only，进程内缓存足够）。
import { open, readFile, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseImageRefs } from "./image-note.ts";

/** 一个会话文件上次扫到的位置与它贡献的引用路径。 */
type FileEntry = {
  /** inode：文件被 rename 替换时变（`sed -i`、编辑器、git checkout）。 */
  ino: number;
  size: number;
  mtimeMs: number;
  /** 已解析到的**字节**偏移：停在最后一个换行之后（不切多字节字符，也不吃掉半行）。 */
  offset: number;
  /** 该文件贡献的引用路径（已 resolve；去重）。 */
  refs: string[];
};

/** 进程内索引：绝对路径 → 上次扫描结果。文件消失时删记录。 */
const index = new Map<string, FileEntry>();

/** 同 home 的在飞扫描（single-flight）：并发 6 个请求只真扫一次。 */
let inFlight: { home: string; promise: Promise<ReadonlySet<string>> } | undefined;

/** 诊断/测试用：真实执行次数与最近一次的读量。行为断言用它证明"没变就不读"。 */
export type ReferenceScanStats = {
  /** 进程内真实扫描次数（不含复用）。 */
  scans: number;
  last:
    | {
        files: number;
        /** 全文读取的文件数（新建 / 被替换 / 变小 / 同尺寸改写嫌疑）。 */
        fullReads: number;
        /** 只读新增字节的文件数。 */
        tailReads: number;
        /** 本次实际读了多少字节（不含 stat）。 */
        bytesRead: number;
        ms: number;
      }
    | undefined;
};

let scanCount = 0;
let lastScan: ReferenceScanStats["last"];

/** 只读诊断：测试用它断言"未变的文件不再被读"，排障用它看扫描成本。 */
export function referenceScanStats(): ReferenceScanStats {
  return { scans: scanCount, last: lastScan };
}

/** 递归列出所有会话 JSONL（`agents/<id>/projects/<pid>/sessions/*.jsonl`）。 */
async function listSessionFiles(home: string): Promise<string[]> {
  const out: string[] = [];
  const agentsDir = join(home, "agents");
  const agents = await readdir(agentsDir, { withFileTypes: true }).catch(() => []);
  for (const agent of agents) {
    if (!agent.isDirectory()) continue;
    const projectsDir = join(agentsDir, agent.name, "projects");
    const projects = await readdir(projectsDir, { withFileTypes: true }).catch(() => []);
    for (const project of projects) {
      if (!project.isDirectory()) continue;
      const sessionsDir = join(projectsDir, project.name, "sessions");
      const files = await readdir(sessionsDir, { withFileTypes: true }).catch(() => []);
      for (const file of files) {
        if (file.isFile() && file.name.endsWith(".jsonl")) out.push(join(sessionsDir, file.name));
      }
    }
  }
  return out;
}

/** 从一段已完成的字节里取引用路径；`consumed` 只覆盖到最后一个换行（半行留给下次）。 */
function refsOfChunk(buffer: Buffer): { refs: string[]; consumed: number } {
  const lastNewline = buffer.lastIndexOf(0x0a);
  const consumed = lastNewline + 1; // 没有换行 → 0：一个字节也不消费
  if (consumed === 0) return { refs: [], consumed };
  const refs: string[] = [];
  for (const line of buffer.subarray(0, consumed).toString("utf8").split("\n")) {
    // 只扫"像引用行"的行：JSONL 一行可能很长，先做一次廉价包含判断再解析
    if (!line.includes("图片 ") && !line.includes("screenshot ")) continue;
    let entry: unknown;
    try { entry = JSON.parse(line); } catch { continue; }
    const message = (entry as { message?: { content?: unknown } }).message;
    const content = message?.content;
    const texts: string[] = [];
    if (typeof content === "string") texts.push(content);
    else if (Array.isArray(content)) {
      for (const block of content) {
        const part = block as { type?: unknown; text?: unknown } | null;
        if (part !== null && part.type === "text" && typeof part.text === "string") texts.push(part.text);
      }
    }
    for (const text of texts) {
      for (const ref of parseImageRefs(text)) {
        const absolute = resolve(ref);
        if (!refs.includes(absolute)) refs.push(absolute);
      }
    }
  }
  return { refs, consumed };
}

/** 读 `[start, end)` 的字节；读不满时返回读到的部分（文件被截断的竞态）。 */
async function readRange(file: string, start: number, end: number): Promise<Buffer> {
  const length = Math.max(0, end - start);
  if (length === 0) return Buffer.alloc(0);
  const buffer = Buffer.alloc(length);
  const handle = await open(file, "r");
  try {
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(buffer, filled, length - filled, start + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return filled === length ? buffer : buffer.subarray(0, filled);
  } finally {
    await handle.close();
  }
}

async function scanOnce(home: string): Promise<ReadonlySet<string>> {
  const started = Date.now();
  const files = await listSessionFiles(home);
  const seen = new Set<string>();
  let fullReads = 0;
  let tailReads = 0;
  let bytesRead = 0;

  for (const file of files) {
    seen.add(file);
    const info = await stat(file).catch(() => undefined);
    if (info === undefined) continue; // 刚被删/挪走：不建记录，下一轮的清理会删掉
    const previous = index.get(file);

    // 指纹完全一致 → 零读（这是绝大多数文件在绝大多数时刻的状态）
    if (
      previous !== undefined &&
      previous.ino === info.ino &&
      previous.size === info.size &&
      previous.mtimeMs === info.mtimeMs
    ) continue;

    /*
     * 能不能续读：只有"同一个 inode 且变大了"才可以。
     * 其余（新建 / 被替换 / 变小 / 同尺寸但 mtime 变）一律全读 ——
     * 同尺寸改写是这套指纹的已知盲区（pi-web 同一取舍），宁可多读一次也不留半份旧索引。
     */
    const canResume =
      previous !== undefined &&
      previous.ino === info.ino &&
      info.size > previous.size &&
      previous.offset <= info.size;

    if (canResume) {
      const bytes = await readRange(file, previous.offset, info.size);
      bytesRead += bytes.length;
      tailReads += 1;
      const chunk = refsOfChunk(bytes);
      const merged = [...previous.refs];
      for (const ref of chunk.refs) if (!merged.includes(ref)) merged.push(ref);
      index.set(file, {
        ino: info.ino,
        size: info.size,
        mtimeMs: info.mtimeMs,
        offset: previous.offset + chunk.consumed,
        refs: merged,
      });
      continue;
    }

    const bytes = await readRange(file, 0, info.size);
    bytesRead += bytes.length;
    fullReads += 1;
    const chunk = refsOfChunk(bytes);
    index.set(file, {
      ino: info.ino,
      size: info.size,
      mtimeMs: info.mtimeMs,
      offset: chunk.consumed,
      refs: chunk.refs,
    });
  }

  for (const path of [...index.keys()]) if (!seen.has(path)) index.delete(path);

  const paths = new Set<string>();
  for (const entry of index.values()) for (const ref of entry.refs) paths.add(ref);

  scanCount += 1;
  lastScan = { files: files.length, fullReads, tailReads, bytesRead, ms: Date.now() - started };
  return paths;
}

/**
 * 扫描所有会话，收集被引用的图片路径。
 *
 * **并发只算一次**：同一时刻的多个调用共享同一个 Promise（旧实现是每个请求各扫一遍，
 * 6 个并发 = 6 × 2.98 s；`test/attachment-references.test.mjs` 用 `scans` 锁住这条）。
 */
export function referencedImagePaths(home: string): Promise<ReadonlySet<string>> {
  if (inFlight !== undefined && inFlight.home === home) return inFlight.promise;
  const promise = scanOnce(home);
  const current = { home, promise };
  inFlight = current;
  const clear = () => { if (inFlight === current) inFlight = undefined; };
  void promise.then(clear, clear);
  return promise;
}

/** 仅测试/热重载用：清空缓存与在飞状态。 */
export function clearReferenceCache(): void {
  index.clear();
  inFlight = undefined;
  scanCount = 0;
  lastScan = undefined;
}

/**
 * 指定会话文件里出现过的图片引用（绝对路径集合）——**按会话**取，给访客的附件鉴权用。
 *
 * 与 `referencedImagePaths()` 的区别：那个是"全库引用集"，用来放行**越界但被会话提到过**的图；
 * 这里是"**这几条会话**提到过的图"，用来回答"这个访客能不能看这张图"（D2/r2-M6）。
 * 不做增量索引：访客的会话数量少、请求也少，每次现读几个文件足够，且不会污染全局索引。
 */
export async function referencedImagePathsOfFiles(files: readonly string[]): Promise<ReadonlySet<string>> {
  const out = new Set<string>();
  for (const file of files) {
    const buffer = await readFile(file).catch(() => undefined);
    if (buffer === undefined) continue;
    for (const ref of refsOfChunk(buffer).refs) out.add(ref);
  }
  return out;
}
