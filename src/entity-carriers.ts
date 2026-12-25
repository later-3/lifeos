// T7 防再犯（A8 · f-ofskfnc9g73a）：「同一个实体只有一套载体」的结构断言。
//
// 背景：M1–M6 把人实体归一成 agents/<id>/（identity 首行 # 身份、名字唯一在 agent.json、
// 头像走 src/avatar.ts、记忆/项目层只有实体一份）。本模块把「不再复发」变成可跑的判据：
// `test/entity-carriers.test.mjs`（真仓 + 真 home + 活性夹具）与 `pnpm entities:check`（门禁）
// 共用这一份实现（同一件事只有一处实现）。
//
// 九条（E1–E9，对应 01-background §1 的 E1–E8 + 人实体豁免钉子）：
// - E1 src/ 里 `readProfile` = 0（函数已删，不许回来）；
// - E2 src/ 非注释代码里读 `user.json` 只允许三个文件（迁移 / 探针 / 工作区裁剪模式），别处 = 0；
// - E3 `agents/<id>/identity.md` 首行必须 `# 身份`；
// - E4 `identity.md` 不含 `- 名称：` 行（名字唯一载体 = agent.json.name）；
// - E5 人的头像走 avatar.ts：server.ts 含 setAgentAvatar 调用；users/<uid>/avatar-* 文件 = 0；
// - E6 记忆无 user 角色：src 非注释 `memory/user` 只允许迁移文件；`<home>/memory/user` 目录 = 0；
// - E7 项目层无第二套：`<home>/users` 目录 = 0；project-skeleton.ts 不出现 users 路径；
// - E8 main.ts 无 backfillUserLayer / user-layer-backfill（启动不回填旧层）；
// - E9 home-check 的人实体豁免在位（`agentKindOf(agent) !== "ai"` → 跳过 AI 模板与默认 Task 校验）。
//
// 家目录读取遵循「真数据只读」：users/** 对 agent 是 none——EPERM 记入 skipped（**不假绿**，
// 也不当问题；合并后目录不存在，ENOENT 即"不存在"= 通过）。srcRoot/home 都由调用方注入，
// 测试用临时夹具做活性（放违规样本 → 必红）。
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export type EntityCarrierIssue = { id: string; detail: string };
export type EntityCarrierReport = { issues: EntityCarrierIssue[]; skipped: string[] };

/** E2 允许提及/读 `user.json` 的文件（相对 srcRoot，posix 分隔）：迁移本体 / 旧目录探针 / 工作区裁剪模式。 */
const USER_JSON_ALLOW = new Set(["migrations/users-id.ts", "profile.ts", "worktree-profile.ts"]);
/** E6 允许出现 `memory/user` 的文件：M3 迁移本体（幂等重入还要读它）。 */
const MEMORY_USER_ALLOW = new Set(["migrations/user-memory.ts"]);

async function isDir(path: string): Promise<boolean> {
  return stat(path).then((info) => info.isDirectory(), () => false);
}

/** 是否"读不进去"（EPERM/权限类）：ENONENT 不算——不存在正是我们想要的状态。 */
function isPermissionError(error: unknown): boolean {
  const code = (error as { code?: string } | undefined)?.code ?? "";
  return code === "EACCES" || code === "EPERM";
}

/** 去掉纯注释行（trim 后以 //、* 或 /* 开头），剩下的才算"代码里出现"。 */
function stripCommentLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => {
      const t = line.trim();
      return !(t.startsWith("//") || t.startsWith("*") || t.startsWith("/*"));
    })
    .join("\n");
}

/** srcRoot 下全部 .ts 文件（相对 posix 路径，sorted）。 */
async function walkTs(srcRoot: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) await walk(join(dir, entry.name), rel);
      else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(rel);
    }
  };
  await walk(srcRoot, "");
  return out.sort();
}

async function readTs(srcRoot: string, rel: string): Promise<string | undefined> {
  return readFile(join(srcRoot, rel), "utf8").catch(() => undefined);
}

/**
 * 跑全部 E1–E9 判据。**只读**：srcRoot 与 home 都不被写入。
 * 家目录读不进（EPERM）→ 记 skipped，不算问题也不假绿。
 */
export async function entityCarrierReport(input: { srcRoot: string; home: string }): Promise<EntityCarrierReport> {
  const { srcRoot, home } = input;
  const issues: EntityCarrierIssue[] = [];
  const skipped: string[] = [];
  const tsFiles = await walkTs(srcRoot);

  // 判据本体文件自身（错误文案里必须提到被禁形状）不参与 E1/E2/E6 扫描——否则门禁自咬。
  // main.ts 的迁移日志路径字面量已改用 migrated.from（唯一源在迁移模块）。
  const scanned = tsFiles.filter((rel) => rel !== "entity-carriers.ts");

  // E1：readProfile 任何形式都不许出现（含注释——回来的第一征兆往往就是一句注释）。
  for (const rel of scanned) {
    const text = await readTs(srcRoot, rel);
    if (text !== undefined && text.includes("readProfile")) {
      issues.push({ id: "E1", detail: `src/${rel} 出现 readProfile（已删函数不得回来）` });
    }
  }

  // E2：非注释代码里 user.json 只许三个文件。
  for (const rel of scanned) {
    if (USER_JSON_ALLOW.has(rel)) continue;
    const text = await readTs(srcRoot, rel);
    if (text === undefined) continue;
    if (stripCommentLines(text).includes("user.json")) {
      issues.push({ id: "E2", detail: `src/${rel} 的非注释代码出现 user.json（第二身份源不得回来；允许的只有 ${[...USER_JSON_ALLOW].join(" / ")}）` });
    }
  }

  // E3/E4：agents/*/identity.md 首行 + 名称行。
  const agentsDir = join(home, "agents");
  if (await isDir(agentsDir).catch(() => false)) {
    let ids: string[] = [];
    try {
      ids = (await readdir(agentsDir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name).sort();
    } catch (error) {
      if (isPermissionError(error)) skipped.push("E3/E4：agents/ 不可读（EPERM），identity 检查跳过");
    }
    for (const id of ids) {
      const text = await readFile(join(agentsDir, id, "identity.md"), "utf8").catch((error: { code?: string }) => {
        if (isPermissionError(error)) skipped.push(`E3/E4：agents/${id}/identity.md 不可读（EPERM），跳过`);
        return undefined;
      });
      if (text === undefined) continue;
      const firstLine = text.split("\n").find((line) => line.trim() !== "") ?? "";
      if (firstLine !== "# 身份") {
        issues.push({ id: "E3", detail: `agents/${id}/identity.md 首行是「${firstLine}」，必须为「# 身份」` });
      }
      if (text.split("\n").some((line) => /^- 名称/.test(line))) {
        issues.push({ id: "E4", detail: `agents/${id}/identity.md 含「- 名称」行（名字唯一载体 = agent.json.name）` });
      }
    }
  } else {
    skipped.push("E3/E4：home 无 agents/ 目录，identity 检查跳过");
  }

  // E5：头像载体——server.ts 必须经 avatar.ts（setAgentAvatar）；users/<uid>/avatar-* 文件 = 0。
  const serverTs = await readTs(srcRoot, "server.ts");
  if (serverTs !== undefined && !serverTs.includes("setAgentAvatar")) {
    issues.push({ id: "E5", detail: "src/server.ts 未出现 setAgentAvatar（头像写入必须走 src/avatar.ts）" });
  }

  // E6：src 非注释 `memory/user` 只许迁移文件；home 的 memory/user 目录 = 0。
  for (const rel of scanned) {
    if (MEMORY_USER_ALLOW.has(rel)) continue;
    const text = await readTs(srcRoot, rel);
    if (text === undefined) continue;
    if (stripCommentLines(text).includes("memory/user")) {
      issues.push({ id: "E6", detail: `src/${rel} 的非注释代码出现 memory/user（旧用户记忆层不得回来；允许的只有 ${[...MEMORY_USER_ALLOW].join(" / ")}）` });
    }
  }
  const memoryUserDir = join(home, "memory", "user");
  if (await isDir(memoryUserDir).catch(() => false)) {
    issues.push({ id: "E6", detail: "home 的 memory/user 目录存在（M3 后应不存在——记忆只有 agents/<ownerId>/memory 一份）" });
  } else {
    try { await readdir(memoryUserDir); } catch (error) {
      if (isPermissionError(error)) skipped.push("E6：memory/user 不可读（EPERM），存在性检查跳过");
    }
  }

  // E7：home 的 users 目录 = 0（user.json / projects / avatar / LEGACY 全在它下面，一处拦干净）；
  //     project-skeleton.ts（实体项目骨架唯一实现）不得出现 users 路径。
  const usersDir = join(home, "users");
  if (await isDir(usersDir).catch(() => false)) {
    issues.push({ id: "E7", detail: "home 的 users 目录存在（M4 后应不存在——人实体的项目层/档案只有 agents/<ownerId>/ 一份）" });
  } else {
    try { await readdir(usersDir); } catch (error) {
      if (isPermissionError(error)) skipped.push("E7：users 不可读（EPERM），存在性检查跳过");
    }
  }
  const skeletonTs = await readTs(srcRoot, "project-skeleton.ts");
  if (skeletonTs !== undefined && skeletonTs.includes("users")) {
    issues.push({ id: "E7", detail: "src/project-skeleton.ts 出现 users 路径（实体项目骨架只建 agents/<id>/projects/）" });
  }

  // E8：启动不回填旧层。
  const mainTs = await readTs(srcRoot, "main.ts");
  if (mainTs !== undefined && /backfillUserLayer|user-layer-backfill/.test(mainTs)) {
    issues.push({ id: "E8", detail: "src/main.ts 出现 backfillUserLayer / user-layer-backfill（启动回填旧用户层不得回来）" });
  }

  // E9：home-check 的人实体豁免在位（人不按 AI 模板查、没有默认 Task(daily) 要求）。
  const homeCheckTs = await readTs(srcRoot, "home-check.ts");
  if (homeCheckTs !== undefined && !homeCheckTs.includes('if (agentKindOf(agent) !== "ai") { counter.n += 1; continue; }')) {
    issues.push({ id: "E9", detail: "src/home-check.ts 的人实体豁免丢失（agentKindOf !== \"ai\" 的 continue 不在了——人不建默认 Task(daily) 的豁免必须保留）" });
  }

  return { issues, skipped };
}
