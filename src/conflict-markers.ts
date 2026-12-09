// 冲突标记门禁（Task 0005）：已提交内容里不得残留未解决的合并标记。
//
// 为什么要有：2026-12-09 的一次合并把「两边都留着」当成了「冲突已解决」——三个标记行
// 连同两侧内容一起被 `git add -A` 提交进 main（家目录仓 `projects/lifeos/todo/todo.md`
// 第 221–244 行）。它在 diff 里和普通新增长得一样，只有真读过那段文本的人才看得出来；
// 而每一次再合并都会在同一段重演（案例 C168）。
//
// 判据（**只此一处实现**，两个调用点：`test/doc-markers.test.mjs`（项目仓）、
// `src/home-check.ts`（家目录仓））：
// 一行以**行首 7 个同类符号**开头，且第 8 个字符是空格或行尾；`=` 这一类要求正好 7 个。
//   - 8 个及以上同类符号不命中（第 8 个字符不是空格）；
//   - markdown 引用 `> x`、表格 `| a |`、setext 下划线 `===` 都不命中；
//   - 只有 `=` 不放宽到「空格 + 内容」：git 的分隔行永远正好 7 个等号，
//     而 markdown 的 setext 下划线允许任意长度（本仓实测 0 处写成 7 个）。
//
// 扫描范围 = **已提交内容**（`git ls-files`），不是「工作区里所有文件」：
// 判据应当与「谁写的、在哪个分支写的」无关，只与「进了版本库的内容」有关。
// 排除项见 `outsideConflictMarkerGate`，理由统一是「那不是 main 的已提交内容」。
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export type ConflictMarkerKind = "start" | "base" | "separator" | "end";

export type ConflictMarkerHit = {
  /** 相对扫描根，正斜杠 */
  path: string;
  /** 1 起 */
  line: number;
  kind: ConflictMarkerKind;
  /** 原行（截断到 120 字符），用于把命中直接打印给人看 */
  text: string;
};

export type ConflictMarkerScan = {
  hits: ConflictMarkerHit[];
  /** 实际读到内容的文件数——活性下限用（判据失效时它会变成 0，测试与 home:check 都断言） */
  scanned: number;
  source: "git" | "walk";
};

const MARKER_SYMBOLS: ReadonlyMap<string, ConflictMarkerKind> = new Map([
  ["<", "start"],
  ["|", "base"],
  ["=", "separator"],
  [">", "end"],
] as const);

/**
 * 一行是不是冲突标记。判据见文件头——**改这里就是改判据**，别在调用点再写一份。
 */
export function conflictMarkerKindOf(rawLine: string): ConflictMarkerKind | undefined {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  if (line.length < 7) return undefined;
  const symbol = line[0];
  if (symbol === undefined) return undefined;
  const kind = MARKER_SYMBOLS.get(symbol);
  if (kind === undefined) return undefined;
  for (let index = 1; index < 7; index += 1) if (line[index] !== symbol) return undefined;
  if (symbol === "=") return line.length === 7 ? "separator" : undefined;
  return line.length === 7 || line[7] === " " ? kind : undefined;
}

/** 一份文本里的全部命中（按行号升序）。`path` 只用于回填结果，不参与判定。 */
export function findConflictMarkers(path: string, text: string): ConflictMarkerHit[] {
  const hits: ConflictMarkerHit[] = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const kind = conflictMarkerKindOf(raw);
    if (kind === undefined) continue;
    hits.push({ path, line: index + 1, kind, text: raw.slice(0, 120) });
  }
  return hits;
}

/** 二进制后缀：冲突标记不可能落在里面，读它们只是浪费 I/O（家目录仓 195 MB 里绝大部分是它们）。 */
const BINARY_EXT = /\.(?:png|jpe?g|gif|webp|bmp|ico|svgz|tiff?|woff2?|ttf|otf|eot|mp4|mov|webm|avi|mkv|mp3|wav|flac|aac|zip|gz|tgz|bz2|xz|7z|rar|pdf|pptx?|xlsx?|docx?|key|pages|numbers|psd|ai|sketch|fig|db|sqlite3?|bin|wasm|pt|ckpt|safetensors)$/i;

/**
 * 这个路径要不要跳过（不进冲突标记扫描）。三条排除项的理由见文件头；
 * 参数是相对仓根的路径，`/` 分隔（git 的输出形态），文件系统遍历也用同一形态。
 */
export function outsideConflictMarkerGate(path: string): boolean {
  const clean = path.replaceAll("\\", "/").replace(/^\.\//, "");
  const segments = clean.split("/");
  if (segments.some((segment) => segment === "node_modules" || segment === "dist" || segment === ".git")) return true;
  if (segments[0] === "reference") return true;
  if (/(?:^|\/)tasks\/[^/]+\/(?:home|repo|worktree)\//.test(clean)) return true;
  return false;
}

/** `git ls-files -z`：已提交内容的清单（含已暂存未提交）；不是 git 仓时抛错，由调用方退回遍历。 */
function gitLsFiles(root: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

/** 不是 git 仓时（例如 install 出来的全新家目录）退回遍历：排除项与 git 路径同一份判据，不跟软链。 */
async function walkFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const visit = async (rel: string): Promise<void> => {
    const entries = await readdir(rel === "" ? root : join(root, rel), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const child = rel === "" ? entry.name : `${rel}/${entry.name}`;
      if (outsideConflictMarkerGate(child)) continue;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await visit(child);
        continue;
      }
      if (!entry.isFile()) continue;
      if (BINARY_EXT.test(child)) continue;
      out.push(child);
    }
  };
  await visit("");
  return out.sort();
}

/**
 * 扫一个根（项目仓或家目录仓）的已提交内容。
 *
 * 两个来源：git 仓用清单（`ls-files`），非 git 仓用遍历。两者都只读，不写任何东西。
 * 读不到的文件（稀疏工作区里跳过检出的路径、已被删除但还在索引里）跳过，不计入 `scanned`。
 */
export async function scanConflictMarkers(root: string): Promise<ConflictMarkerScan> {
  let source: "git" | "walk" = "git";
  let files: string[];
  try {
    files = (await gitLsFiles(root)).split("\0").filter((path) => path !== "");
  } catch {
    source = "walk";
    files = await walkFiles(root);
  }
  const hits: ConflictMarkerHit[] = [];
  let scanned = 0;
  for (const path of files) {
    if (outsideConflictMarkerGate(path) || BINARY_EXT.test(path)) continue;
    const text = await readFile(join(root, path), "utf8").catch(() => undefined);
    if (text === undefined) continue;
    scanned += 1;
    hits.push(...findConflictMarkers(path, text));
  }
  return { hits, scanned, source };
}
