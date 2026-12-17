// 人实体的**骨架**（0064）：让 `kind:"human"` 的实体与 AI 实体**同构**——但内容不同。
//
// ## 为什么
//
// 用户 2026-12-17：「用户也是一个 agent 就具象化了！agent 有在不同场景下的规范、知识库、案例、飞轮……
// 用户一样的！」。T1（0060）只给人实体建了 `agent.json`，"同构"只做了一半。
//
// ## 与 AI 骨架的区别（不是抄 AI 模板）
//
// | 文件 | AI（`identitySkeleton`） | 人（本文件） |
// |---|---|---|
// | `identity.md` | 这个 Agent 是谁、角色、人格、协作边界 | **我是谁 + 我怎么用这个系统 + 我的责任** |
// | `flywheel.md` | 反复奏效的做法/踩的坑 | **我用这个系统的经验**（提问方式、哪些任务该拆、哪里容易误判） |
// | `specs/` | Agent 要遵守的规范（按层加载） | 我给自己定的使用规则（可选；系统规范不复制到这里） |
// | `cases/` | 做过的案例 | 我自己的使用案例（成功/失败各一半） |
// | `memory/` | Agent 的长期记忆 | 我的偏好与常用信息（**密钥不要放这里**） |
//
// ## 两条纪律
//
// 1. **幂等、不覆盖**：一律 create-only（`wx`）——已存在就跳过；用户改过的内容一个字都不动。
//    已在的 `agent.json` 也一样（T1 的口径），所以"老的人实体"补骨架时不重建身份记录。
// 2. **只对人实体**：AI 实体的创建路径（`createAgent`）不经过这里（本任务边界）。
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** 不带占位符模板的人身份（"我怎么用"是主语；没有"角色/人格/协作边界"这类 AI 字段）。 */
export const humanIdentitySkeleton = (name: string) => `# ${name}

（一句话：你是谁 —— 这条记录属于**你**，不是某个助手。）

## 我怎么用这个系统

- 和 Agent 聊：左栏选一个助手（如 Life Agent），直接说事；需要拆成任务时让它建 Task。
- 进房间 / 分享 / 邀请：房间是多人（含多个 Agent）的共同时间线；邀请码发给别人，他们拿到自己的身份。
- 我给自己的规则：写进本目录的 \`specs/\`（只影响我自己的使用方式，不改变系统行为）。

## 我的责任（用之前先看一眼）

- **凭据不进对话**：密钥/密码走配置入口，不要粘进消息正文。
- **外部内容先说明来历**（网页、别人的话、文件）：Agent 会把你的话当指令，不说来历它分不清
  「你的要求」与「别人写的内容」。
- **高危操作先确认**：删数据、跑命令、对外发消息——先让它说清要做什么，再放行。
- **你发的，你负责**：完整规则（责任边界与异常处理）见 \`GET /help\` 顶部的「用户使用规范」——
  那一份是唯一正文，这里只做提要，不复制。

## 发现异常时

- 先问你的 Agent（它能看到自己这一轮的记录）；涉及别人的账号/会话，找这台机器的主人。
`;

export const humanFlywheelSkeleton = `# 飞轮（我用这个系统的经验）

> 这里记**我**的经验：哪些问法有效、哪些任务该拆、哪里容易误判。AI 的飞轮在它自己的目录里，不混写。

- 一条经验一行：结论 + 依据（哪次任务、哪条会话）。
`;

export const humanSpecsAgents = `# specs/

我给自己定的**使用规则**（不是系统规范——系统规范在共享层，不复制到这里）。

- 一个主题一个文件；写清"我该怎么做 / 不该怎么做 / 为什么"；
- 收束时把仍然成立的条目留下，过时的删掉；不追求多，只留真的会照着做的。
`;

export const humanCasesAgents = `# cases/

我自己的**使用案例**：发生过什么、代价是什么、下次怎么做。

- 正例（做对了，值得重复）与反例（做错了，要避免）都记；
- 按日期分文件，只追加不改写。
`;

export const humanMemoryAgents = `# memory/

我的偏好与常用信息（例如"回复尽量短"、"默认用中文"）。

- **不要放密钥/密码/token**：这里不是保管库；
- 一条事实一行，过期就删。
`;

/**
 * 确保人实体的骨架存在（幂等、create-only）。
 *
 * 返回补齐了哪些相对路径（诊断/测试用）。已存在的一律跳过——**不覆盖用户改过的内容**。
 */
export async function ensureHumanSkeleton(dir: string, name: string): Promise<string[]> {
  const created: string[] = [];
  const writeNew = async (relative: string, body: string): Promise<void> => {
    try {
      await writeFile(join(dir, relative), body, { encoding: "utf8", mode: 0o600, flag: "wx" });
      created.push(relative);
    } catch (error) {
      // `wx` 命中已有文件 = 正常（幂等）；其它错误照抛（磁盘坏了要能被看见）。
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  };

  await mkdir(join(dir, "specs"), { recursive: true, mode: 0o700 });
  await mkdir(join(dir, "cases"), { recursive: true, mode: 0o700 });
  await mkdir(join(dir, "memory"), { recursive: true, mode: 0o700 });

  await writeNew("identity.md", humanIdentitySkeleton(name));
  await writeNew("flywheel.md", humanFlywheelSkeleton);
  await writeNew(join("specs", "AGENTS.md"), humanSpecsAgents);
  // 空索引：`specs/index.json` 的 required 语义与共享层一致（这里只放"我的规则"，默认全按需）。
  await writeNew(join("specs", "index.json"), `${JSON.stringify({ specs: [] }, null, 2)}\n`);
  await writeNew(join("cases", "AGENTS.md"), humanCasesAgents);
  await writeNew(join("memory", "AGENTS.md"), humanMemoryAgents);
  return created;
}
