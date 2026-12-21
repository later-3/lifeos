/**
 * `pnpm home:sync` 的规划与执行（Task 0065）。
 *
 * ## 为什么需要
 *
 * `installHome` 是 **create-only**：家目录一旦存在就早退（`src/home.ts:75`），
 * `src/install.ts` 见到 `status: "exists"` 直接 exit 1。于是**模板改了永远进不到安装副本**——
 * 装配读的是安装副本，所以「写了规范但没有任何 Agent 看到」会一直发生（案例 C002，沉没一个月）。
 *
 * ## 同步范围（刻意收窄）
 *
 * **只同步「模板即事实源」的两类**：
 * - `interaction-harness/`（协议正文、骨架、任务类型）
 * - `projects/<pid>/specs/`（规范）
 *
 * **其余一律不碰**，因为它们在家目录里是**活数据**：
 * `agents/`（用户的 Agent 配置与身份）、`config/`（含密钥）、
 * `projects/<pid>/{cases,knowledge,flywheel,todo,tools,features,log.md,…}`（Agent 与用户一直写在里面）。
 * 覆盖这些等于销毁工作。
 *
 * ## 安全约定
 *
 * - **默认 dry-run**：只打印计划，不写。要写必须 `--apply`。
 * - **不删**：安装副本里多出来的文件（例如只存在于家目录的 `robot-car-control/`）**永不删除**，只报告。
 * - 幂等：内容相同的文件记为 `same`，不写。
 */

import { cp, mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

/** 模板里参与同步的路径（相对 `.lifeos/`）——收窄是安全设计，不是省事。 */
export const SYNC_SCOPES = ["interaction-harness", "projects"] as const;

/** 在 `projects/` 下**只**同步这一层子目录（其余的都在家目录里是活数据）。 */
export const SYNC_PROJECT_SUBDIRS = ["specs"] as const;

/**
 * 项目层**单文件**白名单（Task 0017）：**装配/骨架会读、但改动只发生在家目录之外**的那几份。
 *
 * 为什么必须有它：`concept-space.md` / `flywheel.md` 此前不在同步范围 → 仓库里新增的词
 * **装不进 `~/.lifeos`**，所有 Agent 都读不到（"写了 ≠ 被读到"的又一次，Task 0017）。
 *
 * 为什么不凭猜加：只收「模板里有、且 Agent 会读」的三份；`sessions/` `tasks/` `memory/` 等
 * 是**家目录里的活数据**，绝不能同步（家目录的那份更新）。
 */
export const SYNC_PROJECT_FILES = ["AGENTS.md", "concept-space.md", "flywheel.md"] as const;

export type SyncAction = "create" | "overwrite" | "same";

export type SyncEntry = {
  /** 相对 `.lifeos/` 与家目录的同一个路径。 */
  path: string;
  action: SyncAction;
  /** 模板里这份的字节数（报告用）。 */
  bytes: number;
};

export type SyncPlan = {
  entries: SyncEntry[];
  /** 安装副本里有、模板里没有（**不删**，只报告）。 */
  extraInHome: string[];
  /** 落在同步范围之外、因此一个字都不看的路径数（给个数字，防止"以为全同步了"）。 */
  ignoredFiles: number;
};

const isSyncable = (rel: string): boolean => {
  if (rel.startsWith("interaction-harness/")) return true;
  const parts = rel.split("/");
  // projects/<pid>/specs/**
  return parts[0] === "projects" && parts.length >= 3 && (SYNC_PROJECT_SUBDIRS as readonly string[]).includes(parts[2] ?? "");
};

/**
 * 只扫同步范围内的目录，**不扫整个家目录**。
 *
 * 为什么必须这样（2026-12-08 实测）：星目录里每个 Task 的 `home/`、`repo/` 都是 **git worktree**，
 * 而那些 worktree 的检出里又包含 `agents/.../tasks/<NNNN>/…` —— 递归下去是**无限嵌套**，
 * 第一次实现（walk 整个家目录）直接 `RangeError: Maximum call stack size exceeded`。
 * 按范围扫就不会踏进那些挂载点。
 */
async function collectScoped(root: string): Promise<string[]> {
  const out: string[] = [];
  out.push(...await walk(root, "interaction-harness"));
  const projects = await readdir(join(root, "projects"), { withFileTypes: true }).catch(() => []);
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    for (const sub of SYNC_PROJECT_SUBDIRS) {
      out.push(...await walk(root, join("projects", project.name, sub)));
    }
    // Task 0017：项目层单文件（concept-space / flywheel / AGENTS）也在同步面里。
    for (const file of SYNC_PROJECT_FILES) {
      const rel = join("projects", project.name, file);
      const info = await stat(join(root, rel)).catch(() => undefined);
      if (info?.isFile() === true) out.push(rel);
    }
  }
  return out;
}

async function walk(root: string, base = ""): Promise<string[]> {
  const out: string[] = [];
  const entries = await readdir(join(root, base), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const rel = base === "" ? entry.name : `${base}/${entry.name}`;
    if (entry.isDirectory()) out.push(...await walk(root, rel));
    else out.push(rel);
  }
  return out;
}

const sameContent = async (a: string, b: string): Promise<boolean> => {
  const [left, right] = await Promise.all([
    readFile(a).catch(() => undefined),
    readFile(b).catch(() => undefined),
  ]);
  return left !== undefined && right !== undefined && left.equals(right);
};

export async function planHomeSync(templateRoot: string, home: string): Promise<SyncPlan> {
  const templateFiles = await collectScoped(templateRoot);
  const homeFiles = new Set(await collectScoped(home));
  const homeAll = homeFiles;

  const entries: SyncEntry[] = [];
  // 模板很小且没有 worktree，可以安全全扫一遍——只为了报出“有多少文件不看”。
  const ignoredFiles = (await walk(templateRoot)).length - templateFiles.length;
  for (const rel of templateFiles) {
    const source = join(templateRoot, rel);
    const target = join(home, rel);
    const size = await stat(source).then((info) => info.size, () => 0);
    if (!homeAll.has(rel)) {
      entries.push({ path: rel, action: "create", bytes: size });
      continue;
    }
    entries.push({ path: rel, action: (await sameContent(source, target)) ? "same" : "overwrite", bytes: size });
  }

  const extraInHome = [...homeAll].filter((rel) => !templateFiles.includes(rel)).sort();
  entries.sort((a, b) => a.path.localeCompare(b.path));
  return { entries, extraInHome, ignoredFiles };
}

export async function applyHomeSync(templateRoot: string, home: string, plan: SyncPlan): Promise<{ written: string[] }> {
  const written: string[] = [];
  for (const entry of plan.entries) {
    if (entry.action === "same") continue;
    const source = join(templateRoot, entry.path);
    const target = join(home, entry.path);
    await mkdir(dirname(target), { recursive: true });
    await cp(source, target, { force: true });
    written.push(entry.path);
  }
  return { written };
}

/** 报告文本（CLI 与测试共用同一份，避免两处口径）。 */
export function formatSyncPlan(plan: SyncPlan, templateRoot: string, home: string, applied: boolean): string {
  const create = plan.entries.filter((entry) => entry.action === "create");
  const overwrite = plan.entries.filter((entry) => entry.action === "overwrite");
  const same = plan.entries.filter((entry) => entry.action === "same");
  const lines: string[] = [];
  lines.push(`模板：${templateRoot}`);
  lines.push(`家目录：${home}`);
  lines.push(`同步范围：interaction-harness/ 与 projects/<pid>/specs/（其余 ${plan.ignoredFiles} 个模板文件不看）`);
  lines.push("");
  if (overwrite.length > 0) {
    lines.push(`将覆盖 ${overwrite.length} 个：`);
    for (const entry of overwrite) lines.push(`  M ${entry.path}（${(entry.bytes / 1024).toFixed(1)} KB）`);
  }
  if (create.length > 0) {
    lines.push(`将新建 ${create.length} 个：`);
    for (const entry of create) lines.push(`  + ${entry.path}（${(entry.bytes / 1024).toFixed(1)} KB）`);
  }
  if (same.length > 0) lines.push(`内容相同 ${same.length} 个（不写）`);
  if (plan.extraInHome.length > 0) {
    lines.push(`只在安装副本存在 ${plan.extraInHome.length} 个（**不删**，自己决定要不要留）：`);
    for (const rel of plan.extraInHome) lines.push(`  ? ${rel}`);
  }
  lines.push("");
  lines.push(applied ? "已写入（--apply）。" : "这是 dry-run：没有写任何文件。要写入加 --apply。");
  return lines.join("\n");
}

/** 供测试用：把一段文本写进某路径（含建目录）。 */
export const writeFileAt = async (path: string, body: string): Promise<void> => {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, body, "utf8");
};

/** 相对路径（测试断言用）。 */
export const relOf = (root: string, path: string): string => relative(resolve(root), resolve(path));
