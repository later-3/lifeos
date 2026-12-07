// #69 存量补建：Agent 层 feature.json 指针缺失（create-only，幂等）
//
// ## 背景
// `pnpm home:check` 报 3 条：
//   agents/e2e-tester/projects/lifeos/feature/f-5x5c34tk4m3g/  缺少 feature.json
//   agents/frontend-developer/projects/lifeos/feature/f-5x5c34tk4m3g/
//   agents/reviewer/projects/lifeos/feature/f-5x5c34tk4m3g/
//
// 根因：跨 Agent 建 Task 时 `createTask` 只 `mkdir features/<fid>/tasks/`，没补 Agent 层指针。
// frontend-developer 第一轮 P1-1（commit 7d011d5）修了"今后新建的"，**存量还在**。
//
// ## 为什么必须补
// 协议 §5.1/§5.3：Agent 层 `features/<fid>/feature.json` 是指针（只写 id/projectId/sharedPath），
// 作用是「`ls agents/<aid>/projects/<pid>/features/` 就能看出这个 Agent 参与过哪些 feature」。
// 缺了 → 结构即事实失效；且 `home:check` 每次报这 3 条 → **淹没真正的新错误**。
//
// ## 用法
//   node scripts/backfill-feature-pointers.mjs           # dry-run（只打印要建什么）
//   node scripts/backfill-feature-pointers.mjs --write   # 真写（create-only，已存在不覆盖）
//
// 它只补**指针**（三个字段），不碰共享层、不改 members[]、不登记 tasks[]。
import { readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { resolveHome } from "../src/home.ts";
import { ensureFeatureLayer, ensureFeatureRoot } from "../src/project-skeleton.ts";
import { readSharedFeature } from "../src/feature.ts";

const WRITE = process.argv.includes("--write");
const home = resolveHome();

/** 列出所有 Agent × project 下有 features/ 的目录。 */
async function agentProjectDirs() {
  const out = [];
  const agentsRoot = join(home, "agents");
  const agents = await readdir(agentsRoot, { withFileTypes: true }).catch(() => []);
  for (const agent of agents) {
    if (!agent.isDirectory() || agent.name.startsWith(".")) continue;
    const projectsRoot = join(agentsRoot, agent.name, "projects");
    const projects = await readdir(projectsRoot, { withFileTypes: true }).catch(() => []);
    for (const project of projects) {
      if (!project.isDirectory() || project.name.startsWith(".")) continue;
      const featuresDir = join(projectsRoot, project.name, "features");
      if (!existsSync(featuresDir)) continue;
      out.push({ agentId: agent.name, projectId: project.name, featuresDir });
    }
  }
  return out;
}

const plan = [];
for (const { agentId, projectId, featuresDir } of await agentProjectDirs()) {
  const fids = await readdir(featuresDir, { withFileTypes: true }).catch(() => []);
  for (const fid of fids) {
    if (!fid.isDirectory() || fid.name.startsWith(".")) continue;
    const featureId = fid.name;
    const pointer = join(featuresDir, featureId, "feature.json");
    if (existsSync(pointer)) continue;                        // 已有，不动（create-only）

    // 共享层必须是权威：读不到就不补（不编一个 id 出来）
    const shared = await readSharedFeature(projectId, featureId);
    if (shared === undefined) {
      plan.push({ agentId, projectId, featureId, skip: "共享层没有这个 feature（不凭空补指针）" });
      continue;
    }
    plan.push({ agentId, projectId, featureId, dir: join(featuresDir, featureId), sharedDir: join(home, "projects", projectId, "features", featureId) });
  }
}

if (plan.length === 0) {
  console.log("没有缺失的指针 ✅");
  process.exit(0);
}

console.log(`${WRITE ? "补建" : "将补建（dry-run，加 --write 才真写）"} ${plan.length} 条：\n`);
for (const item of plan) {
  const label = `${item.agentId}/projects/${item.projectId}/features/${item.featureId}`;
  if (item.skip !== undefined) { console.log(`  跳过  ${label} —— ${item.skip}`); continue; }
  console.log(`  ${WRITE ? "写入" : "待建"}  ${label}`);
  if (!WRITE) continue;
  await ensureFeatureRoot(join(home, "agents", item.agentId, "projects", item.projectId, "features"));
  await ensureFeatureLayer({
    dir: item.dir,
    kind: "agent",
    manifest: { schemaVersion: 1, id: item.featureId, projectId: item.projectId, sharedPath: item.sharedDir },
  });
}

if (WRITE) console.log("\n完成。跑 `pnpm home:check` 确认那 3 条消失。");
