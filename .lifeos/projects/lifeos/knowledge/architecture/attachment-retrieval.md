# 附件取回（`/api/attachment`）

> 类型：事实现状　来源：Task 0016（引用化取回）、Task 0054（扫描成本）、Task 0001（304 + 缓存分级 + 缩略图，2026-12-09）
> 失效条件：`src/attachment-serve.ts` 的判定/缓存/缩略图实现被替换，或端点响应头契约变化。

## 端点

`GET /api/attachment?path=<绝对路径>[&w=160|320|640]`

| 项 | 事实 |
|---|---|
| 实现 | 路由 `src/server.ts:1957`；判定与读取 `src/attachment-serve.ts` |
| 放行 | 图片扩展名（png/jpg/jpeg/webp/gif/bmp/avif）且（在已注册根内 **或** 被某个会话的引用行提到过）；否则 400/403 |
| 上限 | `MAX_TOOL_IMAGE_BYTES = 10MB`；超限 413 |
| 错误 | `{error:{code,message}}`：`invalid_request` / `invalid_attachment_path` / `not_an_image` / `path_not_allowed` / `attachment_not_found` / `attachment_too_large` |
| 扫描成本 | 根内路径不扫会话（`needsReferencedSet`，Task 0054）；只有越界图片才扫引用行 |

## 缓存（Task 0001）

| 路径形状 | `Cache-Control` | 依据 |
|---|---|---|
| `<home>/attachments/<2hex>/<32hex>.<ext>`（内容寻址，文件名 = 内容 hash） | `private, max-age=31536000, immutable` | `isContentAddressedAttachmentPath`（`src/attachment-serve.ts:73`） |
| 其余被引用路径（工具 `read` 过的任意图，内容可变） | `private, max-age=0, must-revalidate` | 同上，返回另一档 |

- **条件 GET**：`If-None-Match` 命中当前 ETag → **304 无 body**，带同一 `ETag` 与 `Cache-Control`。
  比较用 RFC 9110 §13.1.2 弱比较（`W/` 前缀、逗号列表、`*`），实现 `ifNoneMatchMatches`（`src/attachment-serve.ts:91`）。
- **ETag 形状不变**：`"<字节数>-<round(mtimeMs)>"`（缩略图按缩略图文件自己的 bytes/mtime 生成独立 ETag）。

## 缩略图（Task 0001）

- 仅对**内容寻址附件 + png/jpg/jpeg** 生成；其余情况回原图，并带 `X-Thumb: invalid | unsupported | failed`（不报错）。
- `w` 白名单 `160|320|640`；实现 `thumbnailForRequest`（`src/attachment-serve.ts:233`）。
- 生成：macOS `sips -Z <w> --out <tmp> <src>`，输出格式与源扩展名一致（**不做格式转码**）。
- 磁盘缓存：`~/.lifeos/cache/attachments/<sha1(版本|路径|mtime|size|w)>.<源扩展名>`；
  key 与源版本绑定，源文件变了就换文件名；可整目录删除后按需重建。
- 原子与权限：tmp + `rename`，目录 `0700`、文件 `0600`；同 key 单飞（并发生成只跑一次）。
- 响应头：`Content-Type` 与源一致、`ETag` 独立、`Cache-Control` 同「内容寻址」档；同样支持 304。
- 运行目录义务：`cache/` 与 `cache/attachments/` 各写 `AGENTS.md`（协议 §5.2，`home:check` 强制）；`cache/` 已加入家目录仓 `.gitignore`。

## 实测（2026-12-09，本机真实 HTTP）

同一张 986,396B（3840×2510）截图：

| 请求 | 改造前 | 改造后 |
|---|---|---|
| 重复看（带匹配 ETag） | 200 + 986,396B | **304 + 0B** |
| 首屏 `w=320` | 200 + 986,396B | **43,830B**（首次约 70ms 含 sips；二次 ~1ms） |
| `w=160` | — | 16,218B |
| `w=640` | — | 123,259B |

细节与命令见 Task 0001 的 `evidence/2026-12-09-01-attachment-bytes.md`。验收口径（2026-12-09 裁决）：`w=320` 要求 **≤ 原图 5% 且 ≤48KB**（实测 43,830B = 4.4%）；不做 PNG→JPEG 转码。

## 前端契约（给手机端 T9）

- 缩略图 URL：`/api/attachment?path=…&w=320`（消息图）/ `&w=160`（工具图网格，16,218B）；查看器仍用不带 `w` 的原图（2026-12-09 拍板）。
- 服务端不保证每个 `w` 都有缩略图：`X-Thumb` 存在时说明回的是原图，前端不需要分支处理（字节仍正确）。
