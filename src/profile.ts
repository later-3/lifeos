// 用户档案的**剩余底座**（A2 · T3/T4/T6 承载归一后）。
//
// 人 = `kind:"human"` 的实体（`agents/<id>/agent.json` + `identity.md` + `avatar/`）——
// 名字、头像、身份都在实体那一份载体上，**没有第二份**。
// 旧的 `users/<id>/user.json` / `avatar-*` 已退场；本文件只保留三样还在用的东西：
// - `defaultProfileName()`：新建 human 实体的默认显示名（系统名 → 环境变量 → "我"）；
// - `normalizeAgentName()` / `normalizeName()`：名字归一的**唯一实现**；
// - `existingUserId()`：迁移窗口/写守卫用的旧目录探针（`users/<uid>/user.json` 真在才返回 uid）。
//
// 已退役（不要加回来）：旧档案的读/写/头像函数——读实体用 `readAgent`、写头像走 `src/avatar.ts`。
import { execFile } from "node:child_process";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** 名字长度上限：头像旁显示，太长会挤掉时间戳。 */
export const MAX_PROFILE_NAME = 32;

/**
 * 兜底的显示名：系统全名 → 用户名 → "我"。
 *
 * 为什么读系统账号：用户明确说"先用主系统用户名是可以的，后面他自己要改再编辑"。
 * `id -F` 在 Linux 上不存在，所以失败要能回落，不能抛。
 */
export async function defaultProfileName(): Promise<string> {
  const env = process.env;
  const fromEnv = env.USER ?? env.LOGNAME;
  try {
    const { stdout } = await run("id", ["-F"], { timeout: 2000 });
    const full = stdout.trim();
    if (full !== "") return full.slice(0, MAX_PROFILE_NAME);
  } catch { /* Linux 上没有 id -F：回落 */ }
  return (fromEnv !== undefined && fromEnv.trim() !== "" ? fromEnv.trim() : "我").slice(0, MAX_PROFILE_NAME);
}

export function normalizeName(value: unknown): string | undefined {
  return normalizeAgentName(value, MAX_PROFILE_NAME);
}

/**
 * 名字归一化的**唯一实现**（Task 0006 · S2）：trim → 空白折叠 → 空 → undefined → 截断到 max。
 * max 由调用方显式给（profile=32 / agent=60）——截断行为两处一致，有超长截断用例。
 */
export function normalizeAgentName(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().replace(/\s+/g, " ");
  if (trimmed === "") return undefined;
  return trimmed.slice(0, max);
}

/** 旧用户实体目录名（`users/`）；迁移窗口内仍被写守卫/工作区裁剪当 uid 来源读。 */
export const USERS_RELATIVE_DIR = "users";

/** 头像文件大小上限（旧 profile 头像端点沿用；现在实际写入走 `src/avatar.ts`）。 */
export const MAX_AVATAR_BYTES = 1024 * 1024;

/** 现有用户目录名（不校验内容，只看目录）。 */
async function listUserIds(home: string): Promise<string[]> {
  const entries = await readdir(join(home, USERS_RELATIVE_DIR), { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith(".")).map((entry) => entry.name).sort();
}

/**
 * **已存在的**旧用户实体 id（`users/<uid>/user.json` 真的在）；没有就 `undefined`。
 *
 * 只在迁移窗口内使用（写守卫与 Task 工作区裁剪的 uid 来源）；`users/` 退场后恒为 `undefined`，
 * 调用方按"没有用户层"回退（与既有行为一致）。**不读 `user.json` 里的显示名**——
 * 名字的唯一载体是 human 实体的 `agent.json`。
 */
export async function existingUserId(home: string): Promise<string | undefined> {
  for (const id of await listUserIds(home)) {
    if (await stat(join(home, USERS_RELATIVE_DIR, id, "user.json")).then((info) => info.isFile(), () => false)) return id;
  }
  return undefined;
}
