// 路径的**真实落点**：解析符号链接，并把已经存在的每一段换成盘上的规范名（大小写、Unicode 归一化）。
//
// 为什么需要（coder 0007 · 交叉核对 #2 / #6）：守卫若判的是路径**字符串**，被守卫方有两种办法让"字符串在可写区里、落点不在"：
//   ① 符号链接：`reference/x -> ~/.lifeos/projects/<pid>/knowledge`，经 `reference/x/…` 写到任何地方；
//   ② 大小写 / 归一化变体：大小写不敏感的文件系统（macOS APFS）上 `reference/agents.md` 就是 `reference/AGENTS.md`——
//      tracked 判定按字符串比，被跟踪的主区文档被当成"未跟踪"。
// 两者同一个根因，用同一个机制关：判据一律拿本函数的结果去比。
//
// 用 `realpath.native` 而不是 JS 实现：实测（2026-12-23，APFS）native 版把 `dir/file.md` 还原成 `Dir/File.md`、
// 把 NFD 名字还原成盘上的 NFC；JS 版两个都不动（只解符号链接）。
//
// 目标自己不存在时也算：从目标往上找**第一个存在**的祖先做 realpath，再把剩下的段接回去——
// 只对存在的路径 realpath，会漏掉"新建路径穿过软链"这一整类（`task-git-rm.ts` 的 `realResolveOf` 是同一条教训）。
//
// **存在却解析不了 → `undefined`**（调用方必须拒）：最要紧的是**悬空的符号链接**——它指向的文件还不存在，
// realpath 报的是 ENOENT，和"普通的不存在"长得一样；可往悬空链接里写，文件会建在**链接指向的地方**。
// 靠 `lstat` 分辨：链接本身在（lstat 成功）而 realpath 失败，就不是"不存在"。ELOOP / EACCES / ENOTDIR 同理——
// realpath 过不去的路径，写成文件也过不去，拒了不会误伤。
import { realpath as realpathCallback } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/** `fs.realpath.native`（只有回调形态）：注意**不是** `fs/promises` 的 `realpath`——那个是 JS 实现，不解大小写与归一化。 */
const realpathNative = (path: string): Promise<string> => new Promise((resolve, reject) => {
  realpathCallback.native(path, "utf8", (error, resolved) => (error === null ? resolve(resolved) : reject(error)));
});

/**
 * `path` 的真实落点；存在却解析不了时返回 `undefined`。
 * 不改动 `path` 之外的任何东西（纯读盘：每一段至多一次 realpath 与一次 lstat）。
 */
export async function realPathOf(path: string): Promise<string | undefined> {
  let probe = path;
  const rest: string[] = [];
  for (;;) {
    const real = await realpathNative(probe).catch(() => undefined);
    if (real !== undefined) return rest.length === 0 ? real : join(real, ...rest);
    const stat = await lstat(probe).catch((error: NodeJS.ErrnoException) => error);
    if (!(stat instanceof Error) || stat.code !== "ENOENT") return undefined;   // 在，却解析不了
    const parent = dirname(probe);
    if (parent === probe) return undefined;                                       // 到根了还解析不了
    rest.unshift(basename(probe));
    probe = parent;
  }
}
