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
//
// **同步**（coder 0008）：读守卫（`read/grep/find/ls`）与 `decideToolCall` 是同步接口。若保留 async，
// 就得再写一份同步实现——同一个算法两处实现（`specs/code/api/api.md` 2.7）。路径解析只是每段一次
// `realpath`/`lstat`（亚毫秒），同步不会把事件循环卡住到可观测的程度。
import { lstatSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * **真实落点**的品牌类型（coder 0008）：只有 `realPathOf` 能产出它。
 *
 * 为什么用类型而不是注释：入口（`write`/`edit`/`bash`/读工具）必须先用 `resolveEntryPathOf` 解析，
 * 再交给判据。类型不匹配 = `pnpm typecheck` **编译错误**，不靠"记得调一下"。
 */
export type RealPath = string & { readonly __realPathBrand: "RealPath" };

/**
 * `path` 的真实落点；存在却解析不了时返回 `undefined`。
 * 不改动 `path` 之外的任何东西（纯读盘：每一段至多一次 realpath 与一次 lstat）。
 */
export function realPathOf(path: string): RealPath | undefined {
  let probe = path;
  const rest: string[] = [];
  for (;;) {
    const real = realpathNative(probe);
    if (real !== undefined) return (rest.length === 0 ? real : join(real, ...rest)) as RealPath;
    const stat = lstatOf(probe);
    if (stat === undefined) return undefined;             // 在，却解析不了
    if (stat.code !== "ENOENT") return undefined;
    const parent = dirname(probe);
    if (parent === probe) return undefined;               // 到根了还解析不了
    rest.unshift(basename(probe));
    probe = parent;
  }
}

/** `realpathSync.native`（**不是** JS 实现——JS 版不解大小写与归一化）。取不到 → `undefined`。 */
function realpathNative(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

/** `lstat` 的失败对象（只用来读 `code`）；成功时返回 `undefined`。 */
function lstatOf(path: string): NodeJS.ErrnoException | undefined {
  try {
    lstatSync(path);
    return undefined;
  } catch (error) {
    return error as NodeJS.ErrnoException;
  }
}

/** 路径本身是不是符号链接（不跟随）。用于"工作区挂载点必须是真目录"（coder 0008）。 */
export function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}
