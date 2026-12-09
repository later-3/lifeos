// 会话图片的**只读取回**（Task 0016 · P3-S1）。
//
// 目的：让前端能用 `<img src="/api/attachment?path=…">` 按需取图，而不是让
// `GET /sessions/:sid` 把每张图 base64 内联（实测单会话 33.58 MB 图片 → 上行 4.1 s）。
//
// ## 为什么不能"有路径就读"
//
// 引用行来自会话文件，而会话文件里可以有**任意绝对路径**（`read` 工具读 `/tmp/x.png`、
// 用户项目里的图、甚至 `/etc/...` 若曾被读过）。端点对外暴露，必须自己做边界：
//
//   · 只允许图片扩展名（`mimeTypeOfImagePath`）——非图片一律 400，不做"猜"；
//   · resolve 后必须落在**已注册的根**内（复用 `src/fs.ts` 的 `readRoots()`，与文件浏览器同一套边界）；
//   · 必须是常规文件、且不超过 `MAX_SERVE_BYTES`（与工具图同一上限 `MAX_TOOL_IMAGE_BYTES`）。
//
// 这三道与 `specs/code/api/api.md` 2.5（按已注册根与目录边界过滤、越权 403）一致。
//
// ## 为什么不复用 `/api/fs/content`
//
// 那个端点返回 **JSON**（文本内容，`content: string`），图片会被当二进制/截断处理；
// 而且它没有 `Cache-Control`。图片是**不可变字节**（内容决定路径），应当直接 `c.body()`
// + 长缓存。两者语义不同，硬合会两边都不对。
//
// ## 缓存与缩略图（Task 0001）
//
// 手机经隧道看图的两笔成本不是“字节”而是“往返 + 字节”：
//   · 重复看同一张图：以前每次 200 + 全量 body（实测 986,396B）→ 现在 `If-None-Match` 命中回 **304 无 body**；
//   · 首屏小图也取原图（1–10MB）→ 现在 `?w=320` 生成缩略图（sips + 磁盘缓存 + 单飞），≤ 原图的一个零头。
// 缓存档按路径分两级：内容寻址附件（文件名 = 内容 hash，永不改变）→ `immutable`；
// 其余被引用路径（工具 read 过的任意图，可能被覆盖）→ `must-revalidate` + 304。
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, rename, rm, stat, writeFile, chmod } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readRoots } from "./fs.ts";
import { MAX_TOOL_IMAGE_BYTES } from "./stream-events.ts";

/** 图片扩展名 → MIME。不在表里的一律不当作图片（不做内容嗅探：那会给任意文件开一条读通道）。 */
const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
};

/** 路径的图片 MIME；不是图片返回 undefined（纯函数，可离线穷举）。 */
export function mimeTypeOfImagePath(path: string): string | undefined {
  return MIME_BY_EXT[extname(path).toLowerCase()];
}

/** 内容寻址附件的缓存档：文件名由内容决定，URL 不变则内容不变。 */
export const ATTACHMENT_IMMUTABLE_CACHE = "private, max-age=31536000, immutable";
/** 其余被引用路径：内容可能被覆盖，每次用前必须重新校验（可带 304，成本几毫秒）。 */
export const ATTACHMENT_REVALIDATE_CACHE = "private, max-age=0, must-revalidate";

/** 附件目录名（与 `src/attachments.ts` 的 `ATTACHMENTS_DIR` 同值；不在两模块间建环）。 */
const ATTACHMENTS_DIR_NAME = "attachments";

/** 我们写出来的附件形状：`<2hex>/<32hex>.<ext>`（见 `attachments.ts` 的 `attachmentRelativePath`）。 */
const CONTENT_ADDRESSED_ATTACHMENT = /^[0-9a-f]{2}\/[0-9a-f]{32}\.(png|jpg|jpeg|webp|gif|bmp|avif)$/;

/**
 * 这条路径是不是内容寻址附件（纯函数，可离线穷举）。
 *
 * 为什么不能只看扩展名：引用行里的路径可以是**任何**被工具 read 过的图
 * （`/tmp/shot.png`、项目里的 `docs/x.png`），它们的内容可变——贴 `immutable` 会让
 * 用户永远看到旧图。只有 `<home>/attachments/<2hex>/<32hex>.<ext>` 这种由内容 hash
 * 命名的文件才能享受长缓存。
 */
export function isContentAddressedAttachmentPath(path: string, home: string): boolean {
  const root = resolve(home, ATTACHMENTS_DIR_NAME);
  const rel = relative(root, resolve(path));
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return false;
  return CONTENT_ADDRESSED_ATTACHMENT.test(rel.split(sep).join("/"));
}

/** 某条附件路径的 Cache-Control（两级，只有上面那一条判据）。 */
export function cacheControlForAttachmentPath(path: string, home: string): string {
  return isContentAddressedAttachmentPath(path, home) ? ATTACHMENT_IMMUTABLE_CACHE : ATTACHMENT_REVALIDATE_CACHE;
}

/**
 * `If-None-Match` 是否命中当前 ETag（纯函数）。
 *
 * 按 RFC 9110 §13.1.2 用**弱比较**：`W/"x"` 与 `"x"` 视为同一实体，`*` 命中任意当前表示；
 * 请求头可以是逗号分隔的列表。
 */
export function ifNoneMatchMatches(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  const target = etag.trim();
  return header.split(",").some((raw) => {
    const candidate = raw.trim();
    if (candidate === "*") return true;
    return (candidate.startsWith("W/") ? candidate.slice(2) : candidate) === target;
  });
}

// ── 缩略图（?w=160|320|640）────────────────────────────────────────────────
//
// 用 macOS 自带 `sips` 等比缩到「最长边 = w」，输出格式与源扩展名一致（**不做格式转码**）。
// 只对内容寻址附件 + png/jpg/jpeg 生效；其余情况回原图并带 `X-Thumb` 说明原因，不报错。
// 缓存 key = sha1(版本 | 路径 | mtime | size | w)：源文件一变，key 就变，不会拿旧图。

export const THUMBNAIL_WIDTHS = [160, 320, 640] as const;
export type ThumbnailWidth = (typeof THUMBNAIL_WIDTHS)[number];

/** sips 能读、且能原格式写回的源格式（不做格式转码）。 */
const THUMBNAIL_SOURCE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg"]);

/** 与 `review.ts` 的 git 调用同一档超时：sips 对 10MB 图通常 <1s，15s 是失败而不是慢。 */
const SIPS_TIMEOUT_MS = 15_000;

const runSips = promisify(execFile);

const THUMBNAIL_CACHE_NOTE = `# cache · 可重建的缓存

- 背景：程序生成的派生文件（当前只有附件缩略图），删掉会自动重建。
- 内容：attachments/<sha1(路径|mtime|大小|宽度)>.<扩展名>；key 与源文件版本绑定。
- 何时读：不需要读；磁盘紧张时整目录删除。
- 怎么用：不要手改；不入库（~/.lifeos/.gitignore 已排除）。
`;

const THUMBNAIL_CACHE_FILES_NOTE = `# cache/attachments · 附件缩略图

- 背景：/api/attachment?w= 的派生图缓存（sips 生成），源图在 ~/.lifeos/attachments/。
- 内容：<sha1>.<源扩展名>，可整目录删除，按需重建。
- 何时读：不需要读；排障时可用 sips -g pixelWidth 看尺寸。
- 怎么用：不要手改；不入库。
`;

type ThumbnailCounters = { generated: number; hits: number; failures: number };
const thumbnailCounters: ThumbnailCounters = { generated: 0, hits: 0, failures: 0 };

/** 缩略图生成/命中的计数（与 `referenceScanStats` 同用途：测试锁行为，排障看现状）。 */
export function thumbnailStats(): Readonly<ThumbnailCounters> {
  return { ...thumbnailCounters };
}

/** 测试与排障用：清零计数。 */
export function resetThumbnailStats(): void {
  thumbnailCounters.generated = 0;
  thumbnailCounters.hits = 0;
  thumbnailCounters.failures = 0;
}

/** `?w=` 白名单：只认 160 / 320 / 640；其余（含非数字）一律不生成。 */
export function thumbnailWidthOf(raw: string | undefined): ThumbnailWidth | undefined {
  if (raw === undefined) return undefined;
  const width = Number(raw);
  return (THUMBNAIL_WIDTHS as readonly number[]).includes(width) ? width as ThumbnailWidth : undefined;
}

/** 源格式是否可缩（sips 能读且能原格式写回）。 */
export function canThumbnail(path: string): boolean {
  return THUMBNAIL_SOURCE_EXTENSIONS.has(extname(path).toLowerCase());
}

/** 磁盘缓存路径（纯函数）：`<home>/cache/attachments/<sha1>.<源扩展名>`。 */
function thumbnailCachePath(home: string, source: { path: string; mtimeMs: number; size: number; width: ThumbnailWidth }): string {
  const key = createHash("sha1")
    .update(`v1\0${resolve(source.path)}\0${Math.round(source.mtimeMs)}\0${source.size}\0${source.width}`)
    .digest("hex");
  return join(home, "cache", "attachments", `${key}${extname(source.path).toLowerCase()}`);
}

/** 建缓存目录（首次生成时）；目录由谁创建谁写说明文件（协议 §5.2）。 */
async function ensureThumbnailCacheDir(home: string): Promise<string> {
  const dir = join(home, "cache", "attachments");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(home, "cache", "AGENTS.md"), THUMBNAIL_CACHE_NOTE, { flag: "wx", mode: 0o600 }).catch(() => undefined);
  await writeFile(join(dir, "AGENTS.md"), THUMBNAIL_CACHE_FILES_NOTE, { flag: "wx", mode: 0o600 }).catch(() => undefined);
  return dir;
}

/** 跑一次 sips，写 tmp 后原子 rename；失败返回 undefined（调用方回原图）。 */
async function generateThumbnail(sourcePath: string, width: ThumbnailWidth, outputPath: string): Promise<string | undefined> {
  const tempPath = `${outputPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await runSips("sips", ["-Z", String(width), "--out", tempPath, sourcePath], { timeout: SIPS_TIMEOUT_MS });
    // sips 写出来是 0644（它不认我们的家目录权限约定）；缩略图仍是用户图片，按 0600 收。
    await chmod(tempPath, 0o600);
    await rename(tempPath, outputPath);
    thumbnailCounters.generated += 1;
    return outputPath;
  } catch {
    thumbnailCounters.failures += 1;
    await rm(tempPath, { force: true }).catch(() => undefined);
    return undefined;
  }
}

/** 同 key 的并发生成只跑一次（单飞）：后到的请求等同一个 Promise，不各自起 sips。 */
const thumbnailJobs = new Map<string, Promise<string | undefined>>();

async function cachedThumbnailPath(input: { home: string; path: string; mtimeMs: number; size: number; width: ThumbnailWidth }): Promise<string | undefined> {
  const outputPath = thumbnailCachePath(input.home, input);
  if (await stat(outputPath).then((info) => info.isFile(), () => false)) {
    thumbnailCounters.hits += 1;
    return outputPath;
  }
  const running = thumbnailJobs.get(outputPath);
  if (running !== undefined) return running;
  const job = (async () => {
    try {
      await ensureThumbnailCacheDir(input.home);
    } catch {
      thumbnailCounters.failures += 1;
      return undefined;
    }
    return generateThumbnail(input.path, input.width, outputPath);
  })().finally(() => { thumbnailJobs.delete(outputPath); });
  thumbnailJobs.set(outputPath, job);
  return job;
}

export type ThumbnailOutcome =
  | { kind: "served"; bytes: Buffer; mimeType: string; mtimeMs: number }
  | { kind: "invalid" }
  | { kind: "unsupported" }
  | { kind: "failed" };

/**
 * 为一次 `?w=` 请求取缩略图（纯读 + 必要的生成）。
 *
 * 非 `served` 的三种结果都表示「回原图」：
 *  - `invalid`：`w` 不在白名单（不生成任意尺寸，否则一个端点能产生无数缓存文件）；
 *  - `unsupported`：非内容寻址附件，或 sips 写不回原格式；
 *  - `failed`：sips 失败（调用方记 warn）。
 */
export async function thumbnailForRequest(input: {
  home: string;
  path: string;
  mimeType: string;
  size: number;
  mtimeMs: number;
  rawWidth: string;
}): Promise<ThumbnailOutcome> {
  const width = thumbnailWidthOf(input.rawWidth);
  if (width === undefined) return { kind: "invalid" };
  if (!isContentAddressedAttachmentPath(input.path, input.home) || !canThumbnail(input.path)) {
    return { kind: "unsupported" };
  }
  const thumbPath = await cachedThumbnailPath({ home: input.home, path: input.path, mtimeMs: input.mtimeMs, size: input.size, width });
  if (thumbPath === undefined) return { kind: "failed" };
  const bytes = await readFile(thumbPath).catch(() => undefined);
  const info = bytes === undefined ? undefined : await stat(thumbPath).catch(() => undefined);
  if (bytes === undefined || info === undefined) return { kind: "failed" };
  return { kind: "served", bytes, mimeType: mimeTypeOfImagePath(thumbPath) ?? input.mimeType, mtimeMs: info.mtimeMs };
}

export type ServeError = { code: string; message: string; status: 400 | 403 | 404 | 413 };

/**
 * 会话历史里"被引用过的路径"也算合法来源（Task 0016 · P3 修正）。
 *
 * 为什么必须有这一条（实测抓到的真问题）：工具的 `read` 可以读**任意路径**——
 * `/tmp/map3d.png`、绑定项目里的 `data/s2_recent.jpg`。那 73 张图里
 * **0 张**在 `readRoots()` 的根内（家目录 + fs 注册根），于是全部 403，
 * 界面上就是一堆碎图。而"能显示"恰恰是引用化的前提：
 * 省了传输却看不到图，等于把问题从"慢"换成"坏"。
 *
 * 判据不是"放宽成任意路径"，而是"**这条路径确实被某个会话引用过**"：
 * 由调用方（端点）先扫一遍会话引用行，把集合传进来。这样：
 *  - 攻击面只有"会话里出现过的路径"（本来就属于用户自己的数据）；
 *  - 与 `codex attachment-store` 的 `is_resolvable` 同思路：引用在、文件在，就能取。
 */
export type ReferencedPaths = ReadonlySet<string>;

/** 检查一条路径是否被某个会话引用过（纯函数，便于单测）。 */
export function isReferenced(path: string, referenced: ReferencedPaths): boolean {
  return referenced.has(resolve(path));
}

/**
 * 这个请求**需不需要**「会话引用集合」才能判定（Task 0054）。
 *
 * 为什么必须有这一问：端点以前无条件 `await referencedImagePaths(home)`，而那个集合只用于
 * **越界路径**的放行（`resolveServeTarget` 的 `!withinRoots(...) && !isReferenced(...)`）。
 * 家目录是默认根（`fs.ts:21`），所以 `~/.lifeos/**` 下的图（用户附件、任务证据截图）**自足**，
 * 那份集合一次也用不上 —— 旧实现却让每张图都付全库扫描（实测 2.98 s/次，6 并发 21 s）。
 *
 * 判据与 `resolveServeTarget` 的拒绝顺序一一对应：空/非法字符/非图片 → 根本走不到越权判定；
 * 根内 → 自足；只剩「越界 + 图片」才需要集合。纯函数，可离线穷举。
 */
export function needsReferencedSet(rawPath: string | undefined, roots: readonly string[]): boolean {
  if (rawPath === undefined || rawPath.trim() === "") return false;
  if (/[\u0000\r\n]/.test(rawPath)) return false;
  if (mimeTypeOfImagePath(rawPath) === undefined) return false;
  return !withinRoots(rawPath, roots);
}

/** 越权检查：resolve 之后必须等于某个根或在其前缀内（与 `fs.ts` 的 `guardWithinRoots` 同一条规则）。 */
export function withinRoots(target: string, roots: readonly string[]): boolean {
  const absolute = resolve(target);
  for (const root of roots) {
    const normalized = resolve(root);
    if (absolute === normalized) return true;
    if (absolute.startsWith(normalized.endsWith(sep) ? normalized : normalized + sep)) return true;
  }
  return false;
}

/**
 * 判定一次取回是否允许（**不读文件内容**，只 stat）。
 *
 * 返回 `{ path, mimeType }` 表示可以读；返回 `ServeError` 表示拒绝，调用方直接映射成状态码。
 */
export async function resolveServeTarget(
  rawPath: string | undefined,
  roots: readonly string[],
  referenced?: ReferencedPaths,
): Promise<{ path: string; mimeType: string } | ServeError> {
  if (rawPath === undefined || rawPath.trim() === "") {
    return { code: "invalid_request", message: "需要 path 参数", status: 400 };
  }
  // NUL / 换行等控制字符：路径合法性先按"不像路径就拒"处理，避免奇怪的日志与错误信息
  if (/[\u0000\r\n]/.test(rawPath)) {
    return { code: "invalid_attachment_path", message: "路径包含非法字符", status: 400 };
  }
  const mimeType = mimeTypeOfImagePath(rawPath);
  if (mimeType === undefined) {
    return { code: "not_an_image", message: "只支持图片（png/jpg/webp/gif/bmp/avif）", status: 400 };
  }
  // 两道闸任一通过即可：在已注册根内（文件浏览器那套）**或**被某个会话引用过（工具 read 的历史图）。
  if (!withinRoots(rawPath, roots) && (referenced === undefined || !isReferenced(rawPath, referenced))) {
    return { code: "path_not_allowed", message: "路径不在已注册的根内，也不在任何会话的引用行里", status: 403 };
  }
  const info = await stat(rawPath).catch(() => undefined);
  if (info === undefined || !info.isFile()) {
    return { code: "attachment_not_found", message: "图片不在了（可能被清理或已移动）", status: 404 };
  }
  if (info.size > MAX_TOOL_IMAGE_BYTES) {
    return { code: "attachment_too_large", message: `图片超过 ${MAX_TOOL_IMAGE_BYTES / (1024 * 1024)}MB`, status: 413 };
  }
  return { path: rawPath, mimeType };
}

/** 读字节（只在 `resolveServeTarget` 通过后调用）。 */
export async function readServeBytes(path: string): Promise<Buffer | undefined> {
  return await readFile(path).catch(() => undefined);
}

/** 供端点用的一步式：判定 + 读取。 */
export async function loadAttachmentForServe(
  rawPath: string | undefined,
  referenced?: ReferencedPaths,
  /** 端点已经读过的根（Task 0054）：调用方要先用它判 `needsReferencedSet`，不必再读一次。 */
  knownRoots?: readonly string[],
): Promise<{ bytes: Buffer; mimeType: string; path: string; mtimeMs: number } | ServeError> {
  const roots = knownRoots ?? await readRoots();
  const target = await resolveServeTarget(rawPath, roots, referenced);
  if ("code" in target) return target;
  const bytes = await readServeBytes(target.path);
  if (bytes === undefined) return { code: "attachment_not_found", message: "图片读取失败", status: 404 };
  const info = await stat(target.path).catch(() => undefined);
  return { bytes, mimeType: target.mimeType, path: target.path, mtimeMs: info?.mtimeMs ?? 0 };
}
