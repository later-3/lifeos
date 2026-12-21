// 家目录同步工具（Task 0015）：把 **仓库模板 → 家目录** 的单向同步做成工具。
//
// 为什么不是"放开 ~/.lifeos 的写权"：那等于让任何 bash 都能改家目录（含 config/sessions）。
// 这里只做一件事，且**只有 Life Agent 能调**（TOOL_POLICY admin + 执行层硬校验，与 0009 同款双闸）。
//
// 复用：`planHomeSync` / `applyHomeSync`（`src/home-sync.ts`，`pnpm home:sync` 的同一实现），
// 不另写一份同步逻辑（判据单点）。
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { applyHomeSync, planHomeSync, formatSyncPlan, type SyncPlan } from "./home-sync.ts";

export type HomeInstallInput = {
  templateRoot: string;
  home: string;
  apply: boolean;
};

export type HomeInstallResult =
  | {
    ok: true;
    applied: boolean;
    plan: SyncPlan;
    written: string[];
    text: string;
  }
  | { ok: false; code: "not_template" | "path_escape"; message: string };

/**
 * 防呆（只认模板 → 家目录单向）：
 * - 模板源必须是**仓库根**（有 `.lifeos/` 模板目录）；否则不是模板，拒；
 * - 目标不能等于/落在模板里，模板也不能落在目标里（越界/反向都拒）。
 */
export async function runHomeInstall(input: HomeInstallInput): Promise<HomeInstallResult> {
  const template = resolve(input.templateRoot);
  const home = resolve(input.home);
  if (!existsSync(resolve(template, ".lifeos"))) {
    return { ok: false, code: "not_template", message: `不是模板源（缺 ${resolve(template, ".lifeos")}）：只允许 模板 → 家目录` };
  }
  /*
   * 越界只判"**目标落在模板里**"（反向写入）与两者相等；模板落在目标里是允许的——
   * 开发实例的 worktree 本身就在家目录下（`~/.lifeos/agents/.../repo`），那不是越界。
   */
  if (home === template || home.startsWith(`${template}/`)) {
    return { ok: false, code: "path_escape", message: `目标与模板重叠（template=${template} home=${home}）：拒绝越界同步` };
  }
  // `planHomeSync` 的 root 是**模板的 `.lifeos` 目录本身**（与 `pnpm home:sync` 的 CLI 同口径）。
  const plan = await planHomeSync(resolve(template, ".lifeos"), home);
  if (!input.apply) {
    return { ok: true, applied: false, plan, written: [], text: formatSyncPlan(plan, template, home, false) };
  }
  const { written } = await applyHomeSync(resolve(template, ".lifeos"), home, plan);
  return { ok: true, applied: true, plan, written, text: formatSyncPlan(plan, template, home, true) };
}
