// 运行数据快照（feature f-b75pwn5nnrer · P3′；设计与边界见该 feature 的 `04-阶段与验收.md` P3′
// 与本 Task 的 `02-design.md` §1–§10）。
//
// 它只做一件事：把**不在 git、又不能重建**的四类运行数据全量复制到 `backup/<purpose>/<ts>/`，
// 校验通过后以**符号链接换指**发布成 `latest`。
//
// 七条纪律（每条都能指到一条硬要求或一次实测）：
// 1. **SQLite 一律 `VACUUM INTO`**（不管后端在不在跑）：裸 `cp` 一个 WAL 活库会**丢掉整张表**
//    （实测：Node 24.8 `node:sqlite`，`live.db` 4 KiB + `-wal` 12 KiB，副本 `no such table: t`）。
// 2. **全量复制，不硬链接、不增量**：`sessions/` 是追加写的活文件，硬链会让"快照"随源变化，
//    停在半行的形态与本 feature 要修的 bug 同构（`06-修订二.md` N1）。
// 3. **五步换链**：写 `.tmp-<ts>/` → 校验 → `rename` 成 `<ts>/` → `symlink('<ts>','latest.new')`
//    → `rename('latest.new','latest')`。**③ 必须在 ④ 之前**：符号链接存的是路径字符串，
//    先换链再改名 = `latest` 指向不存在的目录（备份"看起来不见了"）。
// 4. **逐文件校验**：复制前记 `(rel,size)`，复制后逐文件 stat 比对；末行解析按**文件级**（不抽样）。
//    size 不等 → `drifted` 记名（活文件被追加是常态，中止会让运行中的实例永远备不成）；
//    撕裂 / integrity 失败 / 复制错误 → **失败**（`02-design.md` §9.3）。
// 5. **崩溃点安全**：`.tmp-*` 与 `latest.new` 在下次 apply 的锁内先清后写，且每次都列进 `leftovers`。
// 6. **dry-run 一个字节都不改**（不建目录、不建锁、不建链）：空间预检、清单、残留只看不写。
// 7. **权限两层 0700、文件 0600**（`<purpose>/` 与 `<ts>/` 都收），与 `installHome` 同一口径。
//
// 不做：`restore`（后置）；不删别的 purpose 的快照；不跟随符号链接（`lstat` 记名后跳过）。
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { DatabaseSync } from "node:sqlite";
import { isSafeSegment } from "./safe-segment.ts";

/** 四类运行数据的键（写死；`02-design.md` §2 的"不收"清单由此推出）。 */
export type SnapshotClassKey = "sessions" | "state" | "memory" | "config";

export const SNAPSHOT_CLASS_LABEL: Readonly<Record<SnapshotClassKey, string>> = {
  sessions: "会话（agents/<a>/projects/<p>/sessions）",
  state: "运行态（state/）",
  memory: "记忆（三个 roleRoot：agents 一根、agents×projects 一根、projects 一根）",
  config: "配置（config/）",
};

/** `purpose` 的判据：小写字母数字与 `-`，且能安全地当一级目录名（`isSafeSegment`）。 */
export const PURPOSE_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

export type PurposeVerdict = { ok: true; purpose: string } | { ok: false; message: string };

/**
 * 校验 `purpose`。它是**唯一进路径的用户输入**：共享规范「路径片段白名单」要求它既能当目录名、
 * 又不含 `/`、`..`、不以点开头——两条判据都要（正则管字符集，`isSafeSegment` 管长度与 `..`）。
 */
export function validatePurpose(value: unknown): PurposeVerdict {
  if (typeof value !== "string" || value.trim() === "") {
    return { ok: false, message: "purpose 必填：一句话用途（如 \"pre-migration\"），它会进备份路径与审计" };
  }
  const purpose = value.trim();
  if (!PURPOSE_PATTERN.test(purpose)) {
    return { ok: false, message: `purpose 只能用 [a-z0-9-]（小写字母/数字/连字符），且以字母或数字开头：${JSON.stringify(purpose)}` };
  }
  if (!isSafeSegment(purpose)) {
    return { ok: false, message: `purpose 不能当目录名（含 ".."、以点开头或超过 128 字符）：${JSON.stringify(purpose)}` };
  }
  return { ok: true, purpose };
}

/** 快照目录名：本地时区 `YYYYMMDD-HHMMSS`（秒级——同一分钟内连跑两次 `replace` 不能撞名，§9.1）。 */
export function snapshotStamp(now: Date): string {
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** SQLite 文件头 16 字节（`SQLite format 3\0`）。按内容判定，不按扩展名猜（memory 运行时的库名不固定）。 */
export function isSqliteHeader(head: Buffer): boolean {
  return head.length >= 16 && head.toString("latin1", 0, 16) === "SQLite format 3\u0000";
}

/** 会话 JSONL：只有它们做"文件级末行解析"（其他文件没有 JSON 行语义）。 */
function isSessionJsonl(file: { classKey: SnapshotClassKey; rel: string }): boolean {
  return file.classKey === "sessions" && file.rel.endsWith(".jsonl");
}

/** 文件 → 家目录相对路径（统一用 `/`，与 git 习惯一致：它同时是清单键与逐文件比对的键）。 */
function relOf(home: string, abs: string): string {
  return relative(home, abs).split(sep).join("/");
}

/** 家目录仓对 `backup/` 的忽略状态（D9）：`not-a-repo` 时没有"提交进仓"的风险，不阻断。 */
export type SnapshotIgnore = { state: "ignored" | "missing" | "not-a-repo" };

const runGit = promisify(execFile);

/** git 子进程的退出码（只用来答"这里是不是 git 仓"：0 = 是；非 0 = 不是仓/出错）。 */
async function gitExit(cwd: string, args: string[]): Promise<number> {
  try {
    await runGit("git", ["-C", cwd, ...args], { timeout: 15_000 });
    return 0;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "number" ? code : 1;
  }
}

/**
 * D9：真家目录的 `.gitignore` 不会从模板同步过来（`home.ts:76` create-only、`home-sync.ts:32` 不收根 dotfile），
 * 而 `archiveIfDirty` 在建 Task 时把家目录的未跟踪文件**静默提交**——快照一旦没被忽略，manifest 就会进仓历史。
/** 快照目录名（家目录根下；`.gitignore` 那一行写的就是它）。 */
const SNAPSHOT_DIR = "backup";

/**
 * `<home>/.gitignore` 的文本是否忽略家目录根下的 `<name>/` 目录（纯函数，**不经 git**）。
 *
 * 只认"恰好忽略这个目录"的四种写法（`name` `name/` `/name` `/name/`），同一文件内**最后一条**命中的行说了算
 * （与 gitignore 的 last-match 一致：后面的 `!name/` 会撤销）。通配、`name/**`、别的锚定一律不认 → false。
 *
 * 为什么不认全（fail-closed）：调用方的补救文案就是"加一行 `name/`"；认不出更花的写法只会更严（拒 apply），
 * 不会放水。
 */
export function gitignoreIgnoresDir(text: string, name: string): boolean {
  const forms = new Set([name, `${name}/`, `/${name}`, `/${name}/`]);
  let ignored = false;
  for (const raw of text.split("\n")) {
    // 行尾空格除非反斜杠转义否则不算模式的一部分（gitignore 的规则）；`\r` 防 CRLF。
    const line = raw.replace(/\r$/, "").replace(/(?<!\\)\s+$/, "");
    if (line === "" || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    if (!forms.has(negated ? line.slice(1) : line)) continue;
    ignored = !negated;
  }
  return ignored;
}

/**
 * D9：真家目录的 `.gitignore` 不会从模板同步过来（`home.ts:76` create-only、`home-sync.ts:32` 不收根 dotfile），
 * 而 `archiveIfDirty` 在建 Task 时把家目录的未跟踪文件**静默提交**——快照一旦没被忽略，manifest 就会进仓历史。
 *
 * 判据**不经 git**（coder 0007）：直接读 `<home>/.gitignore` 的文本，不跑 `git check-ignore`。
 * 为什么：`check-ignore` 答的是四个来源的合成结果，其中三个（`core.excludesFile` · `config.worktree` · `info/exclude`）
 * 在 Agent 可写位置（沙箱 profile 明确放行 git 元数据目录）——Agent 设一条 excludesFile 就能让自检"过"，
 * 而那不是 D9 要的答案。D9 问的是"**耐久、可检视**的那行规则在不在"：`.gitignore` 是家目录仓里被跟踪的文件，
 * 改它要经过合并；`info/exclude` 与 excludesFile 既不入库也不进任何 diff。
 *
 * "是不是 git 仓"仍然问 git（`rev-parse`）：这不是忽略表的事，配置也伪造不出"不是仓"（要让 git 报错得把 config
 * 改坏，那会让 status/merge 一起失败，不是静默旁路）；不用 `.git` 的存在性替代，是因为家目录可能是某个上层仓的子目录。
 */
export async function ignoreStateOf(home: string): Promise<SnapshotIgnore> {
  const inside = await gitExit(home, ["rev-parse", "--is-inside-work-tree"]);
  if (inside !== 0) return { state: "not-a-repo" };
  const text = await fs.readFile(join(home, ".gitignore"), "utf8").catch(() => undefined);
  return { state: text !== undefined && gitignoreIgnoresDir(text, SNAPSHOT_DIR) ? "ignored" : "missing" };
}

export type SnapshotSkip = { path: string; reason: string };

export type SnapshotFile = {
  /** 家目录相对路径（落点同构：`<ts>/<rel>`）。 */
  rel: string;
  abs: string;
  classKey: SnapshotClassKey;
  /** 复制前的大小（逐文件比对的基准）。 */
  sourceBytes: number;
  sqlite: boolean;
};

export type SnapshotClassReport = {
  key: SnapshotClassKey;
  label: string;
  /** 存在的根（家目录相对路径）；一个都没有时 `missing: true`。 */
  roots: string[];
  missing: boolean;
  files: number;
  bytes: number;
};

export type SnapshotPlan = {
  purpose: string;
  ts: string;
  /** `backup/<purpose>`（绝对路径）。 */
  target: string;
  files: SnapshotFile[];
  skips: SnapshotSkip[];
  classes: SnapshotClassReport[];
  totalFiles: number;
  totalBytes: number;
  availableBytes: number | undefined;
  neededBytes: number;
  spaceOk: boolean;
  /** 目标 `<ts>` 已存在（同一秒内两次）。 */
  targetExists: boolean;
  /** `backup/<purpose>` 已存在且 `latest` 不是符号链接（旧形态），必须先由人处理。 */
  latestNotSymlink: boolean;
  /** 上次崩溃留下的残留（相对 `backup/<purpose>`）：`.tmp-*` 与 `latest.new`。 */
  leftovers: string[];
  /** 家目录仓对 `backup/` 的忽略状态（D9）。 */
  ignore: SnapshotIgnore;
};

export type SnapshotStatus = "planned" | "created" | "rejected" | "failed";

/** 源在复制期间**变长**（活文件被追加）：快照那份仍是它某一刻的完整前缀 → 记名，不阻断。 */
export type SnapshotDrift = {
  path: string;
  /** 计划（复制前）的源大小。 */
  plannedBytes: number;
  /** 快照里那份的大小。 */
  copiedBytes: number;
  /** 复制后回读的源大小。 */
  sourceBytesAfter: number;
};

/**
 * 快照那份**短于计划**：要么复制被截断，要么源在复制期间被截短。
 * 两种都不能当作"漂移"放过去（复制后看不见的那截数据没有别的副本）→ 失败（D2）。
 */
export type SnapshotTruncation = {
  path: string;
  plannedBytes: number;
  copiedBytes: number;
  sourceBytesAfter: number;
};

export type SnapshotVerify = {
  /** 逐文件 size 比对里"源变长"的那些（全量清单，不是抽样）。 */
  drifted: SnapshotDrift[];
  /** 快照那份短于计划（失败）。 */
  truncated: SnapshotTruncation[];
  /**
   * **源本身**末行已撕裂（既有损坏，本 feature 要防的形态）：D3 拍板"允许照样备份 + 点名"——
   * 这份带缺陷的快照仍有诊断价值，阻断只会让人更晚发现。
   */
  sourceTorn: string[];
  /** 快照那份末行不可解析、而源在复制前可解析 → 副本撕裂（失败）。 */
  snapshotTorn: string[];
  /** SQLite 副本 `PRAGMA integrity_check` 不是 ok 的。 */
  sqliteBroken: string[];
  /** 过了 integrity 的 SQLite 数量。 */
  sqliteChecked: number;
};

export type SnapshotResult = {
  ok: boolean;
  status: SnapshotStatus;
  message: string;
  purpose: string;
  /** `backup/<purpose>`（绝对路径）。 */
  target: string;
  ts?: string;
  /** `<target>/<ts>`（created 才有）。 */
  snapshotDir?: string;
  /** `<target>/latest`（created 才有；指向 `<ts>` 的相对符号链接）。 */
  latest?: string;
  files?: number;
  bytes?: number;
  classes?: SnapshotClassReport[];
  space?: { availableBytes: number | undefined; neededBytes: number; ok: boolean };
  leftovers?: string[];
  ignore?: SnapshotIgnore;
  skips?: SnapshotSkip[];
  verify?: SnapshotVerify;
  /** 拒绝/失败的原因（逐条；不做部分成功）。 */
  reasons?: string[];
};

/** 测试注入点（生产不传）：`copyFile` 用来造"S4 复制期间追加一行"的竞态；`freeBytes` 用来造空间不足。 */
export type SnapshotDeps = {
  copyFile?: (src: string, dest: string) => Promise<void>;
  freeBytes?: (path: string) => Promise<number | undefined>;
  now?: Date;
};

const SQLITE_SIDECAR = /-(wal|shm|journal)$/;
const MANIFEST = "manifest.json";
const LOCK = ".lock";
const LATEST = "latest";
const LATEST_NEW = "latest.new";
const TMP_PREFIX = ".tmp-";
const BACKUP_NOTE = `# backup/（运行数据快照）

- 背景：\`lifeos_snapshot\` 把**不在 git、又不能重建**的四类运行数据（sessions / state / memory / config）
  全量复制到这里；每份快照是 \`<purpose>/<YYYYMMDD-HHMMSS>/\`，\`<purpose>/latest\` 是指向最新一份的**相对符号链接**。
- 内容：快照里含会话原文与 \`config/\`（明文 API key）——**不是协作层，不给 Agent 读**（\`authorize/path.ts\` 的 \`backup/**\`）。
- 何时读：恢复、迁移、排障时；日常不用打开。
- 怎么用：不要手改；删旧快照归 \`lifeos_reclaim\`（不在本工具里）。\`.tmp-*\` 与 \`latest.new\` 是崩溃残留，
  下次快照会先清后写，并列在返回的 \`leftovers\` 里。
`;

async function statOrUndefined(path: string): Promise<Awaited<ReturnType<typeof fs.lstat>> | undefined> {
  return fs.lstat(path).catch(() => undefined);
}

async function isDir(path: string): Promise<boolean> {
  const info = await statOrUndefined(path);
  return info?.isDirectory() === true;
}

/** 目录下的真实子目录名（排序；符号链接目录不算——不跟随）。 */
async function subdirsOf(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && !entry.isSymbolicLink()).map((entry) => entry.name).sort();
}

/**
 * 四类根（`02-design.md` §9.7）。**只枚举存在的目录**：缺的那一类在报告里 `missing: true`，
 * 不隐式创建（家目录还没用过的类，不该在快照里凭空出现一个空目录，让人以为"备过了"）。
 */
export async function snapshotRoots(home: string): Promise<Array<{ key: SnapshotClassKey; root: string }>> {
  const roots: Array<{ key: SnapshotClassKey; root: string }> = [];
  const add = async (key: SnapshotClassKey, abs: string): Promise<void> => {
    if (await isDir(abs)) roots.push({ key, root: abs });
  };
  for (const agentId of await subdirsOf(join(home, "agents"))) {
    for (const projectId of await subdirsOf(join(home, "agents", agentId, "projects"))) {
      await add("sessions", join(home, "agents", agentId, "projects", projectId, "sessions"));
      await add("memory", join(home, "agents", agentId, "projects", projectId, "memory"));
    }
    await add("memory", join(home, "agents", agentId, "memory"));
  }
  // 旧的 `memory/user/*`（四角色时代的 user 根）已随 M3（A5）退场——不再枚举，
  // 它不该再进快照（0009 后目录已不存在；谁把它加回来，entity-carriers 的 E6 会拦）。
  for (const projectId of await subdirsOf(join(home, "projects"))) {
    await add("memory", join(home, "projects", projectId, "memory"));
  }
  await add("state", join(home, "state"));
  await add("config", join(home, "config"));
  return roots;
}

/** 读文件头 16 字节（SQLite 判定用；读不到就按"不是 SQLite"处理，真正的读错误在复制时才暴露）。 */
async function headOf(path: string): Promise<Buffer> {
  const handle = await fs.open(path, "r").catch(() => undefined);
  if (handle === undefined) return Buffer.alloc(0);
  try {
    const buffer = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buffer, 0, 16, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * 递归列文件（`lstat`，排序）。
 *
 * 三类跳过（每条都记进 `skips`，不静默）：
 * - **符号链接**：作用域判据会因此失效（链接指向哪里不算数），设计 §7 明说按 lstat 记录并跳过；
 * - **非普通文件**（socket/fifo/设备）：复制它们会阻塞或没有意义；
 * - **SQLite sidecar**（`-wal` / `-shm` / `-journal`）：它们属于被 VACUUM 掉的库，复制过去会被当成
 *   快照库的热日志（打开即回滚）。见 `02-design.md` §9.4。
 */
export async function listSnapshotFiles(home: string): Promise<{
  files: SnapshotFile[];
  skips: SnapshotSkip[];
  classes: SnapshotClassReport[];
}> {
  const files: SnapshotFile[] = [];
  const skips: SnapshotSkip[] = [];
  const classes = new Map<SnapshotClassKey, SnapshotClassReport>();
  for (const key of Object.keys(SNAPSHOT_CLASS_LABEL) as SnapshotClassKey[]) {
    classes.set(key, { key, label: SNAPSHOT_CLASS_LABEL[key], roots: [], missing: true, files: 0, bytes: 0 });
  }
  const walk = async (key: SnapshotClassKey, dir: string): Promise<void> => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const abs = join(dir, entry.name);
      const rel = relOf(home, abs);
      if (entry.isSymbolicLink()) {
        skips.push({ path: rel, reason: "symlink（不跟随）" });
        continue;
      }
      if (entry.isDirectory()) {
        await walk(key, abs);
        continue;
      }
      if (!entry.isFile()) {
        skips.push({ path: rel, reason: "非普通文件（socket / fifo / 设备）" });
        continue;
      }
      if (SQLITE_SIDECAR.test(entry.name)) {
        skips.push({ path: rel, reason: "SQLite sidecar（对应库走 VACUUM INTO，不复制 -wal/-shm/-journal）" });
        continue;
      }
      // 枚举与 lstat 之间文件可能消失（会话被删、日志轮转）：记 skip，不让整次快照因此失败。
      const info = await fs.lstat(abs).catch(() => undefined);
      if (info === undefined) {
        skips.push({ path: rel, reason: "枚举后消失（读不到 lstat）" });
        continue;
      }
      const sqlite = isSqliteHeader(await headOf(abs));
      files.push({ rel, abs, classKey: key, sourceBytes: info.size, sqlite });
      const report = classes.get(key);
      if (report !== undefined) {
        report.files += 1;
        report.bytes += info.size;
      }
    }
  };
  for (const { key, root } of await snapshotRoots(home)) {
    const report = classes.get(key);
    if (report !== undefined) {
      report.roots.push(relOf(home, root));
      report.missing = false;
    }
    await walk(key, root);
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, skips, classes: [...classes.values()] };
}

/** 目标磁盘可用字节；`statfs` 失败 → undefined（报告里写明"未预检"，不阻断安全操作）。 */
async function availableBytesOf(path: string): Promise<number | undefined> {
  const stats = await fs.statfs(path).catch(() => undefined);
  if (stats === undefined) return undefined;
  const bavail = stats.bavail;
  const bsize = stats.bsize;
  if (typeof bavail !== "number" || typeof bsize !== "number") return undefined;
  return bavail * bsize;
}

/** 上次崩溃的残留（相对 `backup/<purpose>`）：`.tmp-*` 与 `latest.new`。只读。 */
async function leftoversOf(target: string): Promise<string[]> {
  const entries = await fs.readdir(target, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.name.startsWith(TMP_PREFIX) || entry.name === LATEST_NEW)
    .map((entry) => entry.name)
    .sort();
}

/** 清单（只读）：四类文件、体积、空间、目标状态、残留。dry-run 的输出就是它。 */
export async function planSnapshot(input: {
  home: string;
  purpose: string;
  ts: string;
  freeBytes?: (path: string) => Promise<number | undefined>;
}): Promise<SnapshotPlan> {
  const { files, skips, classes } = await listSnapshotFiles(input.home);
  const target = join(input.home, "backup", input.purpose);
  const totalBytes = files.reduce((sum, file) => sum + file.sourceBytes, 0);
  const probe = (await isDir(join(input.home, "backup"))) ? join(input.home, "backup") : input.home;
  const availableBytes = await (input.freeBytes ?? availableBytesOf)(probe);
  // 1.2 来自设计 §5（预检余量），不是本实现另定的阈值。
  const neededBytes = Math.ceil(totalBytes * 1.2);
  const targetInfo = await statOrUndefined(join(target, input.ts));
  const latestInfo = await statOrUndefined(join(target, LATEST));
  return {
    purpose: input.purpose,
    ts: input.ts,
    target,
    files,
    skips,
    classes,
    totalFiles: files.length,
    totalBytes,
    availableBytes,
    neededBytes,
    spaceOk: availableBytes === undefined || availableBytes >= neededBytes,
    targetExists: targetInfo !== undefined,
    latestNotSymlink: latestInfo !== undefined && !latestInfo.isSymbolicLink(),
    leftovers: await leftoversOf(target),
    ignore: await ignoreStateOf(input.home),
  };
}

/** 字节数的人读格式（reclaim 的报告与这里共用同一份，不写第二个）。 */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units: readonly string[] = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(1)} ${units[unit] ?? "B"}`;
}

function classLines(classes: SnapshotClassReport[]): string[] {
  return classes.map((entry) =>
    `- ${entry.key}：${entry.missing ? "（无此目录，跳过）" : `${entry.files} 个文件 / ${formatBytes(entry.bytes)}（${entry.roots.length} 个根）`}`);
}

/**
 * 文件级"末行可解析"（S5）。判据是三条：非空文件必须以换行结尾（撕裂写入没有）、
 * 取最后一条非空行、它必须是合法 JSON。**不抽样**——每个 `.jsonl` 都跑。
 *
 * 为什么从尾部读：会话文件可达几 MB，整份读进内存再找末行是没必要的；
 * 只有当末行本身超过一个窗口时才扩大窗口（最大 256 MB，超过则明确报"末行过长"而不是 OOM）。
 */
export async function lastJsonLineOf(abs: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const info = await fs.lstat(abs);
  if (info.size === 0) return { ok: true };              // 建了会话还没写：合法
  let window = Math.min(info.size, 64 * 1024);
  for (;;) {
    const start = Math.max(0, info.size - window);
    const chunk = await readRange(abs, start, info.size - start);
    if (chunk === undefined) return { ok: false, reason: "读不到末尾内容（文件在复制期间被截断？）" };
    const lastByte = chunk[chunk.length - 1];
    if (lastByte !== 0x0a) {
      // 末尾不是换行 = 最后一行写到一半。窗口读的**总是文件尾**，所以这一条与窗口大小无关（增长也没用）。
      return { ok: false, reason: "最后一行没有结尾换行（写到一半）" };
    }
    let end = chunk.length - 1;
    while (end >= 0 && chunk[end] === 0x0a) end -= 1;
    if (end < 0) return { ok: true };                     // 只有空行
    const lineStart = chunk.lastIndexOf(0x0a, end);
    if (lineStart < 0 && start > 0) {
      if (window < 256 * 1024 * 1024) {
        window *= 4;
        continue;
      }
      return { ok: false, reason: "末行超过 256 MB，无法在内存中校验" };
    }
    const line = chunk.subarray(lineStart + 1, end + 1).toString("utf8");
    try {
      JSON.parse(line);
      return { ok: true };
    } catch {
      return { ok: false, reason: "末行不是合法 JSON（写到一半）" };
    }
  }
}

/** 从 `start` 读 `length` 字节；`read` 允许短读，所以循环到读完（短读用 0 填充 = 视为失败）。 */
async function readRange(abs: string, start: number, length: number): Promise<Buffer | undefined> {
  const handle = await fs.open(abs, "r").catch(() => undefined);
  if (handle === undefined) return undefined;
  try {
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, start + offset);
      if (bytesRead <= 0) return undefined;
      offset += bytesRead;
    }
    return buffer;
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** 一个 SQLite 的副本：先只读连接（不触发源库写），只读打不开再回退读写连接试一次。 */
async function vacuumInto(src: string, dest: string): Promise<void> {
  const attempt = (readOnly: boolean): void => {
    const db = new DatabaseSync(src, readOnly ? { readOnly: true } : {});
    try {
      db.exec(`VACUUM INTO '${dest.replace(/'/g, "''")}'`);
    } finally {
      db.close();
    }
  };
  try {
    attempt(true);
  } catch (error) {
    try {
      attempt(false);
    } catch {
      throw error;
    }
  }
}

/** 副本的 `PRAGMA integrity_check`（必须逐字等于 ok）。 */
function integrityOkOf(path: string): boolean {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
    return rows.length === 1 && Object.values(rows[0] ?? {})[0] === "ok";
  } finally {
    db.close();
  }
}

async function chmodQuiet(path: string, mode: number): Promise<void> {
  await fs.chmod(path, mode).catch(() => undefined);
}

/** 递归收权限：目录 0700、文件 0600（在 rename 之前做——发布后再 chmod 会有一段时间是宽权限）。 */
async function tighten(root: string): Promise<void> {
  await chmodQuiet(root, 0o700);
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const abs = join(root, entry.name);
    if (entry.isDirectory()) await tighten(abs);
    else if (entry.isFile()) await chmodQuiet(abs, 0o600);
  }
}

/** 锁文件的判活：`process.kill(pid, 0)`；ESRCH = 进程不在（残留锁）。 */
function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"; // 存在但无权发信号 = 还活着
  }
}

type LockHandle = { release: () => Promise<void> };

/** 锁文件内容解析（崩溃可能写了一半：解析不了就当残留锁，不抛）。 */
function safeJsonOf(text: string): { pid?: number; ts?: string } | undefined {
  try {
    const parsed = JSON.parse(text) as { pid?: unknown; ts?: unknown };
    return {
      ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
      ...(typeof parsed.ts === "string" ? { ts: parsed.ts } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * 取 `<purpose>/.lock`（`wx`）。已存在时读 pid：**活着就拒**（`busy`），已不在就删掉重取一次。
 * 不用"多久没动算超时"这类阈值（协议 §3.13）：判据是"写它的那个进程还在不在"。
 */
async function acquireLock(target: string, ts: string): Promise<LockHandle | undefined> {
  const path = join(target, LOCK);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const handle = await fs.open(path, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, ts, startedAt: new Date().toISOString() }));
      await handle.close();
      return {
        release: async () => {
          // 只删"还是我们这次写的那份"（pid + ts）：防崩溃重试后误删新持有者的锁。
          const recorded = await fs.readFile(path, "utf8").catch(() => undefined);
          const parsed = recorded === undefined ? undefined : safeJsonOf(recorded);
          if (parsed !== undefined && (parsed.pid !== process.pid || parsed.ts !== ts)) return;
          await fs.rm(path, { force: true }).catch(() => undefined);
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const recorded = await fs.readFile(path, "utf8").catch(() => undefined);
      const parsed = recorded === undefined ? undefined : safeJsonOf(recorded);
      if (parsed !== undefined && pidAlive(parsed.pid ?? Number.NaN)) return undefined;
      // 崩溃写了一半（解析不了）或进程已不在 → 残留锁，删掉重取一次。
      await fs.rm(path, { force: true }).catch(() => undefined);
    }
  }
  return undefined;
}

/** `backup/` 与它的说明文件（`wx`：已有则不动——运行数据目录纪律，backend 2.13）。 */
async function ensureBackupNote(backupRoot: string): Promise<void> {
  await fs.mkdir(backupRoot, { recursive: true, mode: 0o700 });
  await chmodQuiet(backupRoot, 0o700);
  await fs.writeFile(join(backupRoot, "AGENTS.md"), BACKUP_NOTE, { flag: "wx", mode: 0o600 })
    .catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
}

/**
 * 写 manifest（`<ts>/manifest.json`）：类 → 根/文件数/字节、SQLite 逐个结果、跳过与漂移的原因。
 * 写在**校验之后、rename 之前**：它描述的是"这份快照有什么"，不是被复制的数据本身。
 */
function manifestOf(input: {
  purpose: string; ts: string; home: string; classes: SnapshotClassReport[];
  files: SnapshotFile[]; skips: SnapshotSkip[]; verify: SnapshotVerify;
  sqlite: Array<{ path: string; sourceBytes: number; snapshotBytes: number }>;
  leftoversRemoved: string[]; tool: string;
}): string {
  return `${JSON.stringify({
    schemaVersion: 1,
    tool: input.tool,
    purpose: input.purpose,
    ts: input.ts,
    createdAt: new Date().toISOString(),
    home: input.home,
    classes: input.classes.map((entry) => ({
      key: entry.key, label: entry.label, roots: entry.roots, files: entry.files, bytes: entry.bytes, missing: entry.missing,
    })),
    totals: {
      files: input.files.length,
      sourceBytes: input.files.reduce((sum, file) => sum + file.sourceBytes, 0),
    },
    sqlite: input.sqlite,
    verify: input.verify,
    skips: input.skips,
    leftoversRemoved: input.leftoversRemoved,
  }, null, 2)}\n`;
}

/** 家目录 `.gitignore` 那行（dry-run 与 apply 的拒绝文案共用一份措辞）。 */
function ignoreLine(ignore: SnapshotIgnore): string {
  if (ignore.state === "ignored") return "家目录 .gitignore：已忽略 backup/";
  if (ignore.state === "not-a-repo") return "家目录不是 git 仓：跳过 .gitignore 预检（没有 archiveIfDirty 风险）";
  return "⚠ 家目录 .gitignore 缺 backup/：真跑会把快照（含 manifest）提交进家目录仓——apply 会被拒";
}

function plannedMessage(plan: SnapshotPlan): string {
  const space = plan.availableBytes === undefined
    ? "空间：未预检（statfs 不可用，不阻断）"
    : `空间：可用 ${formatBytes(plan.availableBytes)} / 预计需要 ${formatBytes(plan.neededBytes)} → ${plan.spaceOk ? "够" : "不足（apply 会被拒）"}`;
  return [
    `快照计划（dry-run，一个字节都没改）：purpose=${plan.purpose} → ${plan.target}/${plan.ts}/`,
    ...classLines(plan.classes),
    `合计：${plan.totalFiles} 个文件 / ${formatBytes(plan.totalBytes)}`,
    space,
    plan.leftovers.length > 0 ? `残留（上次崩溃）：${plan.leftovers.join(", ")}（apply 时会先清）` : "残留：无",
    ignoreLine(plan.ignore),
    plan.skips.length > 0 ? `跳过：${plan.skips.length} 个（符号链接 / 非普通文件 / SQLite sidecar）` : "跳过：无",
    "apply:true 才会落盘。",
  ].join("\n");
}

class SnapshotFailure extends Error {
  readonly reasons: string[];
  /** 失败时的校验明细（工具回执与排障要看"哪一条、差多少"）。 */
  readonly verify: SnapshotVerify | undefined;
  constructor(reasons: string[], verify?: SnapshotVerify) {
    super(reasons.join("；"));
    this.reasons = reasons;
    this.verify = verify;
  }
}

/**
 * 全链：清单 → 空间/目标预检 → 锁 → 清残留 → 复制 → 校验 → manifest → 收权限 →
 * ③ rename → ④ symlink → ⑤ rename →（replace）删旧快照。
 *
 * 拒绝与失败都**不动已发布的 latest**：`<ts>/` 只在完整且校验通过后才出现。
 */
export async function runSnapshot(input: {
  home: string;
  purpose: unknown;
  apply: boolean;
  replace: boolean;
  deps?: SnapshotDeps;
}): Promise<SnapshotResult> {
  const purposeVerdict = validatePurpose(input.purpose);
  if (!purposeVerdict.ok) {
    return {
      ok: false, status: "rejected", message: `快照被拒：${purposeVerdict.message}`,
      purpose: typeof input.purpose === "string" ? input.purpose.trim() : "", target: "", reasons: [purposeVerdict.message],
    };
  }
  const purpose = purposeVerdict.purpose;
  const stamp = snapshotStamp(input.deps?.now ?? new Date());
  const plan = await planSnapshot({
    home: input.home, purpose, ts: stamp,
    ...(input.deps?.freeBytes !== undefined ? { freeBytes: input.deps.freeBytes } : {}),
  });
  const base = {
    purpose, target: plan.target,
    files: plan.totalFiles,
    bytes: plan.totalBytes,
    classes: plan.classes,
    skips: plan.skips,
    leftovers: plan.leftovers,
    ignore: plan.ignore,
    space: { availableBytes: plan.availableBytes, neededBytes: plan.neededBytes, ok: plan.spaceOk },
    ts: stamp,
  };
  if (!input.apply) {
    return { ok: true, status: "planned", message: plannedMessage(plan), ...base };
  }

  /** 预检（在动盘之前）：四类为空 / 目标已存在 / latest 不是符号链接 / 空间不足。 */
  const reasons: string[] = [];
  if (plan.totalFiles === 0) {
    // 空快照 = 一份"看起来备份过了"的空目录：宁可拒，也不让人以为有保护。
    reasons.push("四类范围内一个文件都没有（检查 LIFEOS_HOME 是否指错，或这台机器确实还没产生运行数据）");
  }
  if (plan.latestNotSymlink) {
    reasons.push(`${plan.target}/latest 存在但不是符号链接（旧形态）：先由人确认并移除它，再跑快照`);
  }
  if (plan.targetExists) {
    reasons.push(`目标已存在：${plan.target}/${stamp}（同一秒内已有一份；等一秒或换 purpose）`);
  }
  if (!plan.spaceOk) {
    reasons.push(`空间不足：可用 ${plan.availableBytes === undefined ? "未知" : formatBytes(plan.availableBytes)} < 预计 ${formatBytes(plan.neededBytes)}（含 1.2 余量）`);
  }
  if (plan.ignore.state === "missing") {
    // D9：模板的忽略规则不会自动落到真家目录；不拦的话第一次真快照之后，建 Task 的存档会把 manifest 提交进仓。
    reasons.push("家目录 .gitignore 缺 backup/：apply 会把快照提交进家目录仓（先在家目录的 .gitignore 里加一行 backup/，再重跑）");
  }
  if (reasons.length > 0) {
    return { ok: false, status: "rejected", message: `快照被拒（未动盘）：${reasons.join("；")}`, ...base, reasons };
  }

  const backupRoot = dirname(plan.target);
  let lock: LockHandle | undefined;
  try {
    await ensureBackupNote(backupRoot);
    await fs.mkdir(plan.target, { recursive: true, mode: 0o700 });
    await chmodQuiet(plan.target, 0o700);
    lock = await acquireLock(plan.target, stamp);
  } catch (error) {
    // 建目录/取锁就失败（权限、路径被占）：同样走 failed 结果，不把异常甩给工具层。
    return {
      ok: false, status: "failed", ...base,
      message: `快照失败（未开始复制）：${backupRoot} 不可写或不可用`,
      reasons: [`${(error as NodeJS.ErrnoException).code ?? "error"}：${error instanceof Error ? error.message : String(error)}`],
    };
  }
  if (lock === undefined) {
    return {
      ok: false, status: "rejected", ...base,
      message: `快照被拒（另一个快照正在写 ${plan.target}）：看 ${join(plan.target, LOCK)} 的 pid；确认它不在后删掉锁再试`,
      reasons: ["busy：同一 purpose 已有快照在写"],
    };
  }
  const tmpDir = join(plan.target, `${TMP_PREFIX}${stamp}-${process.pid}-${randomUUID().slice(0, 8)}`);
  try {
    // 锁内重新看一遍目标与残留（并发窗口里可能有别人做完了一次）。
    const fresh = await leftoversOf(plan.target);
    if ((await statOrUndefined(join(plan.target, stamp))) !== undefined) {
      return { ok: false, status: "rejected", message: `快照被拒：目标已存在 ${join(plan.target, stamp)}（并发完成了一份）`, ...base, reasons: ["target-exists"] };
    }
    const leftoversRemoved: string[] = [];
    for (const name of fresh) {
      await fs.rm(join(plan.target, name), { recursive: true, force: true });
      leftoversRemoved.push(name);
    }

    await fs.mkdir(tmpDir, { recursive: true, mode: 0o700 });
    const copy = input.deps?.copyFile ?? ((src: string, dest: string) => fs.copyFile(src, dest));
    const sqliteSizes: Array<{ path: string; sourceBytes: number; snapshotBytes: number }> = [];
    const copied: string[] = [];
    const verify: SnapshotVerify = {
      drifted: [], truncated: [], sourceTorn: [], snapshotTorn: [], sqliteBroken: [], sqliteChecked: 0,
    };
    /** 复制前源就已经撕裂的文件（D3：它决定"副本撕裂"是不是**既有损坏**）。 */
    const sourceTornBefore = new Set<string>();
    /** 复制后回读的源大小（D2：区分"源变长"与"副本被截断"）。 */
    const sourceBytesAfterOf = new Map<string, number>();
    for (const file of plan.files) {
      const dest = join(tmpDir, ...file.rel.split("/"));
      await fs.mkdir(dirname(dest), { recursive: true, mode: 0o700 });
      if (isSessionJsonl(file)) {
        const verdict = await lastJsonLineOf(file.abs);
        if (!verdict.ok) {
          sourceTornBefore.add(file.rel);
          verify.sourceTorn.push(`${file.rel}：${verdict.reason}`);
        }
      }
      if (file.sqlite) await vacuumInto(file.abs, dest);
      else await copy(file.abs, dest);
      await chmodQuiet(dest, 0o600);
      copied.push(file.rel);
      if (file.sqlite) {
        sqliteSizes.push({ path: file.rel, sourceBytes: file.sourceBytes, snapshotBytes: (await fs.stat(dest)).size });
      } else {
        const after = await fs.lstat(file.abs).catch(() => undefined);
        sourceBytesAfterOf.set(file.rel, after?.size ?? file.sourceBytes);
      }
    }

    // ② 校验：逐文件 size（全量）+ integrity + 文件级末行（源与副本分开判，D2/D3）。
    for (const file of plan.files) {
      const dest = join(tmpDir, ...file.rel.split("/"));
      const info = await fs.stat(dest).catch(() => undefined);
      if (info === undefined) throw new SnapshotFailure([`复制后找不到产物：${file.rel}`]);
      if (file.sqlite) {
        if (!integrityOkOf(dest)) verify.sqliteBroken.push(file.rel);
        else verify.sqliteChecked += 1;
      } else if (info.size < file.sourceBytes) {
        const sourceAfter = sourceBytesAfterOf.get(file.rel) ?? file.sourceBytes;
        if (info.size === sourceAfter) {
          // D8：源在复制期间被**原子重写成更小的一份**，副本忠实于新状态（copied == sourceAfter）——这是 drift，不是截断。
          verify.drifted.push({
            path: file.rel, plannedBytes: file.sourceBytes, copiedBytes: info.size, sourceBytesAfter: sourceAfter,
          });
        } else {
          // 副本既短于计划、也不等于复制后的源：复制被截断（D2）——失败。
          verify.truncated.push({
            path: file.rel, plannedBytes: file.sourceBytes, copiedBytes: info.size, sourceBytesAfter: sourceAfter,
          });
        }
      } else if (info.size > file.sourceBytes) {
        // 源在复制期间被追加 = 常态，记名不阻断（`02-design.md` §9.3）。
        verify.drifted.push({
          path: file.rel, plannedBytes: file.sourceBytes, copiedBytes: info.size,
          sourceBytesAfter: sourceBytesAfterOf.get(file.rel) ?? file.sourceBytes,
        });
      }
      if (isSessionJsonl(file)) {
        const verdict = await lastJsonLineOf(dest);
        // 源复制前就撕裂 → 副本跟着撕裂是**既有损坏**（D3 拍板：不阻断、点名）；
        // 源可解析而副本不可解析 → 复制期间写了一半，失败。
        if (!verdict.ok && !sourceTornBefore.has(file.rel)) {
          verify.snapshotTorn.push(`${file.rel}：${verdict.reason}`);
        }
      }
    }
    if (verify.sqliteBroken.length > 0 || verify.snapshotTorn.length > 0 || verify.truncated.length > 0) {
      throw new SnapshotFailure([
        ...verify.sqliteBroken.map((path) => `${path}：PRAGMA integrity_check != ok`),
        ...verify.truncated.map((entry) =>
          `${entry.path}：快照短于计划（计划 ${entry.plannedBytes} B，副本 ${entry.copiedBytes} B，复制后源 ${entry.sourceBytesAfter} B）——复制被截断或源被截短`),
        ...verify.snapshotTorn,
      ], verify);
    }

    const manifest = manifestOf({
      purpose, ts: stamp, home: input.home, classes: plan.classes, files: plan.files,
      skips: plan.skips, verify, sqlite: sqliteSizes, leftoversRemoved, tool: "lifeos_snapshot",
    });
    await fs.writeFile(join(tmpDir, MANIFEST), manifest, { mode: 0o600 });
    await tighten(tmpDir);

    // ③ 先改名成最终目录（目标不存在 → 原子）。
    const snapshotDir = join(plan.target, stamp);
    try {
      await fs.rename(tmpDir, snapshotDir);
    } catch (error) {
      throw new SnapshotFailure([`③ rename 失败（${(error as NodeJS.ErrnoException).code ?? "?"}）：${tmpDir} → ${snapshotDir}`]);
    }

    // ④ 相对目标的符号链接（换机/换 home 不断链）。
    const latestNew = join(plan.target, LATEST_NEW);
    const latest = join(plan.target, LATEST);
    try {
      await fs.symlink(basename(snapshotDir), latestNew);
      // ⑤ 只换链接本身：单步原子。
      await fs.rename(latestNew, latest);
    } catch (error) {
      return {
        ok: false, status: "failed", ...base, snapshotDir, latest,
        files: copied.length,
        bytes: sqliteSizes.reduce((sum, entry) => sum + entry.snapshotBytes, 0)
          + plan.files.filter((file) => !file.sqlite).reduce((sum, file) => sum + file.sourceBytes, 0),
        verify,
        message: `快照已完整（${snapshotDir}）但换链失败：${(error as NodeJS.ErrnoException).code ?? "?"}；修好后重跑一次即可（新快照会再次换链）`,
        reasons: [`④⑤ 换链失败：${error instanceof Error ? error.message : String(error)}`],
      };
    }

    // replace：只留这一份（latest 已指向新的；只删同一 purpose 下的其它快照目录）。
    const removed: string[] = [];
    if (input.replace) {
      for (const entry of await fs.readdir(plan.target, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === stamp || entry.name.startsWith(".")) continue;
        await fs.rm(join(plan.target, entry.name), { recursive: true, force: true });
        removed.push(entry.name);
      }
    }

    const bytes = plan.files.reduce((sum, file) => {
      const sqlite = sqliteSizes.find((entry) => entry.path === file.rel);
      return sum + (sqlite?.snapshotBytes ?? file.sourceBytes);
    }, 0);
    const lines = [
      `快照完成：${snapshotDir}`,
      `latest → ${stamp}（相对符号链接；${LATEST} 与 ${snapshotDir} 同层）`,
      ...classLines(plan.classes),
      `合计：${copied.length} 个文件 / ${formatBytes(bytes)}`,
      `校验：SQLite ${verify.sqliteChecked} 个 integrity=ok；会话文件 ${plan.files.filter(isSessionJsonl).length} 个末行已解析`
        + (verify.sourceTorn.length > 0 ? `（其中源本身已撕裂 ${verify.sourceTorn.length} 个，见下）` : ""),
      verify.drifted.length > 0
        ? `漂移（复制期间被追加，快照仍是完整前缀）：${verify.drifted.length} 个 → ${verify.drifted.map((entry) => `${entry.path}（${entry.plannedBytes}→${entry.copiedBytes} B）`).join(", ")}`
        : "漂移：无",
      verify.sourceTorn.length > 0
        ? `源本身已撕裂（既有损坏，未阻断，manifest 已点名）：${verify.sourceTorn.join("；")}`
        : "",
      plan.skips.length > 0 ? `跳过：${plan.skips.map((skip) => skip.path).join(", ")}` : "跳过：无",
      leftoversRemoved.length > 0 ? `已清残留：${leftoversRemoved.join(", ")}` : "",
      removed.length > 0 ? `replace：删掉旧快照 ${removed.join(", ")}` : "",
    ].filter((line) => line !== "");
    return {
      ok: true, status: "created", message: lines.join("\n"),
      ...base, latest, snapshotDir, files: copied.length, bytes, verify,
    };
  } catch (error) {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    const reasons = error instanceof SnapshotFailure
      ? error.reasons
      : [`${(error as NodeJS.ErrnoException).code ?? "error"}：${error instanceof Error ? error.message : String(error)}`];
    return {
      ok: false, status: "failed", ...base,
      message: [`快照失败（半份已删，latest 未动）：${plan.target}/${stamp} 未发布`, ...reasons.map((reason) => `- ${reason}`)].join("\n"),
      reasons,
      ...(error instanceof SnapshotFailure && error.verify !== undefined ? { verify: error.verify } : {}),
    };
  } finally {
    await lock.release();
  }
}

/** 审计行（工具外壳调；**只记结构化事实**，不写路径内容以外的正文）。 */
export function snapshotAuditDetail(result: SnapshotResult, input: { apply: boolean; replace: boolean }): string {
  return JSON.stringify({
    purpose: result.purpose,
    apply: input.apply,
    replace: input.replace,
    status: result.status,
    ...(result.ts !== undefined ? { ts: result.ts } : {}),
    ...(result.files !== undefined ? { files: result.files } : {}),
    ...(result.bytes !== undefined ? { bytes: result.bytes } : {}),
    drifted: result.verify?.drifted.length ?? 0,
    truncated: result.verify?.truncated.length ?? 0,
    sourceTorn: result.verify?.sourceTorn.length ?? 0,
    skips: result.skips?.length ?? 0,
    ...(result.space !== undefined ? { spaceOk: result.space.ok } : {}),
    ...(result.reasons !== undefined ? { reasons: result.reasons.slice(0, 5) } : {}),
  });
}
