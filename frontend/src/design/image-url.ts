/**
 * 图片 URL 的两类纯规则（Task 0007）：**重试用的 cache-bust** 与 **保存用的文件名**。
 *
 * 为什么单列一个 .ts 而不是写进组件：两条都是「输入字符串 → 输出字符串」的判定，
 * 而判定错会以"图不出现/文件名叫 undefined.png"的形式静默出问题。放进纯函数，
 * Node 测试可以穷举（`test/image-url.test.mjs`），组件只调用（frontend 2.13）。
 */

/** 重试时追加的查询参数名。`retry=1,2,3…`：每次重试都是一个新 URL，绕开失败响应的缓存。 */
export const RETRY_PARAM = "retry";

/** 附件接口的路径（缩略图只能加在它上面）。 */
const ATTACHMENT_PATH = "/api/attachment";

/**
 * 缩略图宽度的白名单——与后端 `src/attachment-serve.ts` 的 `THUMBNAIL_WIDTHS` **同值**。
 *
 * 为什么要对齐：后端只认 160/320/640，别的值回**原图**并带 `X-Thumb: invalid`。
 * 前端如果发一个不在表里的数，“缩略图”会静默变成全量下载 —— 花了改造的钱、没拿到收益，
 * 而且界面上看不出来（图照样显示）。所以这里用字面量联合类型把它变成编译期错误。
 */
export const THUMB_WIDTHS = [160, 320, 640] as const;
export type ThumbWidth = (typeof THUMB_WIDTHS)[number];

/**
 * 缩略图 URL（Task 0007 · P4）：只给 `/api/attachment?path=` **追加 `w`**，其余 URL 原样。
 *
 * 只改这一种 URL 的理由：`?w=` 是附件接口的参数，`data:`（老会话的内联图）、`blob:`、
 * 外部 `https://` 图片都不经过我们的后端，加参数只会弄坏它们。
 *
 * 后端对“不支持的图”（非内容寻址附件 / 非 png·jpg）会**回原图**并带 `X-Thumb`——
 * 所以这里不需要另做兼容判断：拿不到缩略图就自动回退原图（任务书 §4「自动回退」）。
 */
export function thumbUrlOf(src: string, width: ThumbWidth): string {
  if (!(THUMB_WIDTHS as readonly number[]).includes(width)) return src;
  let url: URL;
  try {
    url = new URL(src, "http://local.invalid");
  } catch {
    return src;
  }
  if (url.pathname !== ATTACHMENT_PATH || url.searchParams.get("path") === null) return src;
  url.searchParams.set("w", String(width));
  // 以相对形式返回（保留原 URL 的形状，不把 base 带出去）
  return `${url.pathname}?${url.searchParams.toString()}`;
}

/**
 * 重试用的 URL：**只给这一次请求**换一个地址，正常 URL 一个字节都不动。
 *
 * 为什么不改正常 URL（如每次都带 `?v=` 时间戳）：那会让 HTTP 缓存与 304 全部失效，
 * 每张图每次都重新下载（T8 的缩略图/304 收益直接归零）。失败重试是罕见事件，
 * 只把它自己变成新 URL 就够了。
 *
 * `data:` / `blob:` 不动：它们不经过 HTTP 缓存，加参数只会破坏它们本身（data URI 的
 * 分号是语法的一部分）。`retry === 0` 表示"正常请求"，原样返回。
 */
export function retrySrcOf(src: string, retry: number): string {
  if (retry <= 0 || src === "") return src;
  if (src.startsWith("data:") || src.startsWith("blob:")) return src;
  const separator = src.includes("?") ? "&" : "?";
  return `${src}${separator}${RETRY_PARAM}=${retry}`;
}

/** `data:` URI 的 MIME（`data:image/png;base64,…` → `image/png`）；不是 data URI 返回 undefined。 */
function mimeOfDataUri(src: string): string | undefined {
  if (!src.startsWith("data:")) return undefined;
  const head = src.slice("data:".length, src.indexOf(",") === -1 ? undefined : src.indexOf(","));
  const mime = head.split(";")[0]?.trim() ?? "";
  return mime === "" ? undefined : mime;
}

const EXT_OF_MIME: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
  "image/bmp": "bmp",
  "image/heic": "heic",
};

const HAS_EXTENSION = /\.([a-z0-9]{2,5})$/i;

/** 路径里的最后一段（`/tmp/a b.png` → `a b.png`）；没有则 undefined。 */
function baseNameOf(path: string): string | undefined {
  const tail = path.split("/").filter((part) => part !== "").pop();
  if (tail === undefined || tail === "." || tail === "..") return undefined;
  return tail;
}

/** 去掉文件系统/URL 里不能出现的字符，并压掉多余空白。 */
function sanitizeName(raw: string): string {
  return raw
    // eslint-disable-next-line no-control-regex -- 控制字符正是要去掉的那一类
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

/**
 * 保存图片时的文件名（`download` 属性的值）。
 *
 * 优先级（"可读"是这个函数的唯一目标：用户在「文件」App 里要能认出来）：
 *  1. URL 的 `path` 查询参数（附件接口的形状 `/api/attachment?path=…`）→ 原始文件名；
 *  2. URL 自己的最后一段路径（`/static/shot-3.png`）→ 同上；
 *  3. `alt` 文案（老会话的 `data:` URI 没有路径可用）；
 *  4. 兜底 `图片`。
 * 没有扩展名时按 MIME 补（data URI 自带 MIME；否则 `.png` —— 我们转发的图都是 PNG 系）。
 *
 * 为什么按 `path` 而不是 `URL.pathname`：附件接口的 pathname 恒为 `/api/attachment`，
 * 拿它当文件名，163 张图会全部存成"attachment"（重名互相覆盖）。
 */
export function fileNameOf(src: string, alt = ""): string {
  const mime = mimeOfDataUri(src);
  const extensionOfMime = mime === undefined ? undefined : (EXT_OF_MIME[mime] ?? mime.split("/")[1]);

  let candidate: string | undefined;
  if (mime === undefined) {
    try {
      const url = new URL(src, "http://local.invalid");
      const path = url.searchParams.get("path");
      candidate = (path === null ? undefined : baseNameOf(path)) ?? baseNameOf(url.pathname);
    } catch {
      candidate = undefined; // 非法 URL：走 alt 兜底
    }
  }

  const base = sanitizeName(candidate ?? "") || sanitizeName(alt) || "图片";
  if (HAS_EXTENSION.test(base)) return base;
  return `${base}.${extensionOfMime ?? "png"}`;
}
