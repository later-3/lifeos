// 项目归属回填（Task 0010 · docs/06）：给本机所有 `projects/<pid>/project.json` 补 `owner`。
//
// 为什么是回填而不是"读时缺省就够"：缺省规则只解决读（`ownerOf`），写回磁盘才能让
// `home:check` / 外部工具 / 将来的归属转交看到同一个事实；两者都要有，但**判定只有一处**
// （缺省 = `ownerOf`，本文件只负责把缺省落盘）。
//
// 幂等：已有合法 owner 的行不动（只补缺的），重复跑 0 行。
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { writeTextAtomic } from "../atomic-file.ts";
import { ensureOwnerUser } from "../identity.ts";
import { parseProjectOwner } from "../project-registry.ts";
import { resolveHome } from "../home.ts";

export type ProjectOwnerBackfillResult = { updated: number; kept: number; failed: number };

export async function backfillProjectOwner(home: string = resolveHome()): Promise<ProjectOwnerBackfillResult> {
  const result: ProjectOwnerBackfillResult = { updated: 0, kept: 0, failed: 0 };
  const owner = { kind: "user" as const, id: ensureOwnerUser().id };
  const root = join(home, "projects");
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const file = join(root, entry.name, "project.json");
    let raw: string;
    try {
      raw = await readFile(file, "utf8");
    } catch {
      continue;                                    // 没有 project.json：不是项目层，跳过
    }
    let data: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) { result.failed += 1; continue; }
      data = parsed as Record<string, unknown>;
    } catch {
      result.failed += 1;                          // 坏 JSON 不猜，计数上报
      continue;
    }
    if (parseProjectOwner(data.owner) !== undefined) { result.kept += 1; continue; }
    try {
      await writeTextAtomic(file, JSON.stringify({ ...data, owner }, null, 2) + "\n");
      result.updated += 1;
    } catch {
      result.failed += 1;
    }
  }
  return result;
}
