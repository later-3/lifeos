// 系统提示装配与模型选择（2026-10-18 用户拍板，方案 E 定稿）：
//  - customPrompt：`agent.json` 基本信息一行（Task 0004 · S1）+ identity.md → **替换 Pi 默认前言（preamble）**；
//  - harness：作为**独立自定义区域** `<lifeos_interaction_harness>`（经内联 extension 写入 systemPromptOptions.sections）；
//  - Pi 的 `<tools>`/`<rules>` 由 extension 从「Pi 自己的默认渲染结果」原样抽取后回填——不手写、自动跟随 Pi 更新；
//  - `<docs>`（Pi 文档指引）有意不保留。
// 模型优先级 A（有效默认）：Agent 个人（workspace/config.json）→ 系统（config/settings.json）
// → 模型清单第一项（Life OS 隐式默认，和 Agent 配置弹窗的 fallback 同源）→ 都没有才交给 Pi 回落。
// “有效默认”必须同时给新会话和顶部显示用，否则界面显示的模型和真正会用的模型会分叉。
import { readdir, readFile, stat } from "node:fs/promises";
import type { InlineExtension } from "@earendil-works/pi-coding-agent";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { applyImageBudget, imageBytesOf } from "./image-budget.ts";
import { formatImageNote, isImageNoteText } from "./image-note.ts";
import { reinjectRecentImages } from "./attachments.ts";
import { log } from "./logging.ts";
import { PAYLOAD_TOO_LARGE } from "./failure.ts";
import { readLimits, recordObservedToFile } from "./payload-limit.ts";
import { resolveHome } from "./home.ts";
import { readProjectManifest } from "./projects.ts";
import { resolveTaskDocDir } from "./tasks.ts";
import { listMyGroups } from "./group-index.ts";
import { sharedFeatureDirOf } from "./feature.ts";
import { agentKindOf, readAgent, type AgentDefinition } from "./agents.ts";

export type ModelChoice = { defaultProvider: string; defaultModel: string; defaultThinkingLevel?: string };

/**
 * 新建会话在"没有任何配置"时拿到的思考档位 = Pi 的默认值。
 * 来源：pi/packages/coding-agent/src/core/defaults.ts 的 `DEFAULT_THINKING_LEVEL`；
 * test/thinking-default.test.mjs 会读那个文件比对，Pi 改了这里会红。
 */
export const DEFAULT_PI_THINKING_LEVEL = "medium";

const readJson = async (path: string): Promise<Record<string, unknown> | undefined> =>
  readFile(path, "utf8").then((text) => JSON.parse(text) as Record<string, unknown>, () => undefined);
const readText = async (path: string): Promise<string | undefined> =>
  readFile(path, "utf8").then((text) => text, () => undefined);
/** 文件大小（字节）；读不到 → undefined（按需索引行写“大小未知”，不编数字）。 */
const fileSizeOf = async (path: string): Promise<number | undefined> =>
  stat(path).then((info) => info.size, () => undefined);

function toChoice(data: Record<string, unknown> | undefined): ModelChoice | undefined {
  if (data === undefined) return undefined;
  const provider = data.defaultProvider;
  const model = data.defaultModel;
  if (typeof provider !== "string" || provider === "" || typeof model !== "string" || model === "") return undefined;
  const thinking = data.defaultThinkingLevel;
  return {
    defaultProvider: provider,
    defaultModel: model,
    ...(typeof thinking === "string" && thinking !== "" ? { defaultThinkingLevel: thinking } : {}),
  };
}

/** Agent 个人模型默认：agents/<id>/workspace/config.json。 */
export async function readAgentModelChoice(agentId: string): Promise<ModelChoice | undefined> {
  return toChoice(await readJson(join(resolveHome(), "agents", agentId, "projects", "workspace", "config.json")));
}

/** 系统默认：config/settings.json（字段名与 Pi 的 settings 同源）。 */
export async function readSystemModelChoice(): Promise<ModelChoice | undefined> {
  return toChoice(await readJson(join(resolveHome(), "config", "settings.json")));
}

/** 模型清单第一项 = Life OS 的隐式默认（和 Agent 配置弹窗「settings ?? 第一个 provider」一致）。 */
async function readCatalogModelChoice(): Promise<ModelChoice | undefined> {
  const data = await readJson(join(resolveHome(), "config", "models.json"));
  const providers = data?.providers;
  if (providers === undefined || typeof providers !== "object" || providers === null) return undefined;
  for (const [provider, value] of Object.entries(providers as Record<string, unknown>)) {
    const models = (value as { models?: unknown } | undefined)?.models;
    if (!Array.isArray(models)) continue;
    const first = models.find((model): model is { id: string } =>
      typeof model === "object" && model !== null && typeof (model as { id?: unknown }).id === "string");
    if (first !== undefined) return { defaultProvider: provider, defaultModel: first.id };
  }
  return undefined;
}

type SpecIndexEntry = { id?: unknown; path?: unknown; required?: unknown };

/** 一条规范的加载方式（Task 0064）。 */
export type SpecEntry = {
  path: string;
  /** 索引里的 id（按需索引行用它当标题；缺省用目录名）。 */
  id: string;
  /**
   * 是否必读：**缺省 = 必读**（保守方向）。
   *
   * 为什么缺省必读（Task 0064 · 2026-12-08 用户拍板）：漏标的代价是「多注入几 KB」，
   * 而「该必读的被漏标成按需」的代价是 **Agent 违反纪律且没人发现**。方向必须选安全的那边。
   * 显式写 `"required": false` 才变成按需（只注入一行索引，正文由 Agent 自己 read）。
   */
  required: boolean;
};

/**
 * 规范路径去重（Task 0008）：同一份正文只处理一次；**同一路径被不同 label 认领时要能被发现**。
 *
 * 为什么单独一个纯函数：它是“静默丢层”的唯一拦截点——`specRoots` 里两层配到同一目录时，
 * 旧写法（只 `has(path)`）会让后面那层无声失效。返回 `conflictWith` 交给调用方记日志，判定本身可穷举断言。
 */
export function claimSpecPath(
  seen: Map<string, string>,
  path: string,
  label: string,
): { load: boolean; conflictWith?: string } {
  const prior = seen.get(path);
  if (prior === undefined) {
    seen.set(path, label);
    return { load: true };
  }
  return prior === label ? { load: false } : { load: false, conflictWith: prior };
}

/** 读一层的 specs/index.json，返回规范条目（只允许本层目录内，防止索引越界）。 */
async function readSpecEntries(root: string): Promise<SpecEntry[]> {
  const data = await readJson(join(root, "index.json"));
  const entries = data?.specs;
  if (!Array.isArray(entries)) return [];
  const rootAbs = resolve(root);
  const out: SpecEntry[] = [];
  for (const entry of entries as SpecIndexEntry[]) {
    if (typeof entry.path !== "string" || entry.path.trim() === "") continue;
    const path = resolve(rootAbs, entry.path);
    const rel = relative(rootAbs, path);
    if (rel.startsWith("..") || isAbsolute(rel) || rel === "") continue;
    const id = typeof entry.id === "string" && entry.id.trim() !== "" ? entry.id.trim() : basename(resolve(path, ".."));
    out.push({ path, id, required: entry.required !== false });
  }
  return out;
}

/** 优先级 A 的有效默认裁决（只给结论与来源，不构造 Pi 对象）。 */
export async function resolveModelChoice(agentId: string): Promise<{ choice: ModelChoice; source: "agent" | "settings" | "catalog" } | undefined> {
  const agentChoice = await readAgentModelChoice(agentId);
  if (agentChoice !== undefined) return { choice: agentChoice, source: "agent" };
  const systemChoice = await readSystemModelChoice();
  if (systemChoice !== undefined) return { choice: systemChoice, source: "settings" };
  const catalogChoice = await readCatalogModelChoice();
  if (catalogChoice !== undefined) return { choice: catalogChoice, source: "catalog" };
  return undefined;
}

/** 当前 Task 的类型规则：Agent × 项目 → 共享项目 → 协议默认，找到第一份（协议 §3.7）。 */
async function resolveTypeRulesPath(agentId: string, projectId: string, type: string): Promise<string | undefined> {
  const home = resolveHome();
  const candidates = [
    join(home, "agents", agentId, "projects", projectId, "task-types", type, "AGENTS.md"),
    join(home, "projects", projectId, "task-types", type, "AGENTS.md"),
    join(home, "interaction-harness", "task-types", type, "AGENTS.md"),
  ];
  for (const path of candidates) {
    if (await readText(path) !== undefined) return path;
  }
  return undefined;
}

/** 一层的说明索引：只列「说明文件在哪、里面有什么」，不注入正文（协议 §9）。 */
async function layerIndex(label: string, root: string): Promise<string[]> {
  const hasNote = (await readText(join(root, "AGENTS.md"))) !== undefined;
  if (!hasNote) return [];
  const names = (await readdir(root, { withFileTypes: true }).catch(() => []))
    .filter((entry) => entry.name !== "AGENTS.md" && !entry.name.startsWith("."))
    .map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort();
  return [`- ${label}：${join(root, "AGENTS.md")}（有：${names.join("、") || "无"}）`];
}

/**
 * 装配（协议 §9）：
 * - 常驻：协议正文、协议目录说明；
 * - 规范：按 §4.3 顺序逐层追加（共享 workspace → Agent 默认 workspace → 共享项目 → feature → Agent × 项目 → Task），不覆盖、不扫描其他层；
 * - 当前 Task：只加载指针指向的那一个的 `AGENTS.md`、`task.md` 与类型规则；
 * - 其余层只给说明文件索引。
 * identity.md 单独作为 customPrompt（Agent 本身）。
 */
export type PromptParts = {
  customPrompt: string;
  harnessSection: string;
  /**
   * 本轮发起方身份段（Task 0014 · D8′）：`<lifeos_current_speaker>…</lifeos_current_speaker>`。
   * 由 `agent-host` 在每轮开始时从会话最新的 `lifeos_turn_origin` 算出来，
   * 经 `getParts()` 重新装配（与 Task 切换同一机制）。
   */
  speakerSection?: string;
  sources: string[];
};

/** 每次 run 都重新装配（Task 在会话中途可切换）；固定 parts 仍可用于离线测试。 */
export type PromptPartsSource = PromptParts | (() => Promise<PromptParts>);

export async function buildPromptParts(agentId: string, projectId: string, taskId?: string, featureId?: string): Promise<PromptParts> {
  const home = resolveHome();
  const harnessRoot = join(home, "interaction-harness");
  const agentDir = join(home, "agents", agentId);
  const projectDir = join(agentDir, "projects", projectId);
  const sharedWorkspace = join(home, "projects", "workspace");
  const sharedProject = join(home, "projects", projectId);
  const sections: string[] = [];
  const sources: string[] = [];

  const pushFile = async (title: string, path: string): Promise<void> => {
    const text = await readText(path);
    if (text === undefined || text.trim() === "") return;
    sources.push(path);
    sections.push(`## ${title}\n\n${text.trim()}`);
  };

  // 常驻：协议正文与协议目录说明
  await pushFile("协议正文 · protocol.md", join(harnessRoot, "protocol.md"));
  await pushFile("协议目录说明 · AGENTS.md", join(harnessRoot, "AGENTS.md"));

  // 规范：逐层追加，同一份正文只加载一次（通用 → 具体：共享先于私有）
  const specRoots: Array<{ label: string; root: string }> = [
    { label: "共享 workspace", root: join(sharedWorkspace, "specs") },
    /*
     * Agent 默认 workspace（Task 0008 · 2026-12-23）：`agents/<id>/projects/workspace/specs/` 是
     * **这个 Agent 的跨项目规范/经验**——协议 §4.4 明写「Agent 跨项目的经验也放在这里」。
     * 它此前不在 specRoots 里，于是“协议指定放这里”的规范在具体项目的会话里**读不到**（缺陷，不是取舍）。
     *
     * 位置：共享 workspace 之后、共享项目之前（通用 → 具体收窄）。
     * `projectId === "workspace"` 时不加：那时它与「Agent × 项目 workspace」**指向同一个目录**，
     * 同一份正文只能出现一次（§4.3）。
     */
    ...(projectId !== "workspace"
      ? [{ label: "Agent 默认 workspace", root: join(agentDir, "projects", "workspace", "specs") }]
      : []),
    ...(projectId !== "workspace" ? [{ label: `共享项目 ${projectId}`, root: join(sharedProject, "specs") }] : []),
    /*
     * feature 层（Task 0064 补）：协议 §5.1 说 feature 层有 `specs/`，实际目录也有，
     * 但此前的 `specRoots` 只有四层（共享 workspace / 共享项目 / Agent×项目 / Task）——
     * **写在 feature 里的规范没有任何 Agent 会看到**。
     *
     * 顺序（Task 0008 修对，2026-12-23）：按协议 §4.3 与「通用 → 具体」——feature 是**共享**的
     * （`sharedFeatureDirOf`，一个需求下所有参与者可读），Agent × 项目 是**这个 Agent 私有**的，
     * 所以 feature 在前。此前的数组把 feature 排在 Agent×项目之后，与协议和注释都不一致（存量漂移）。
     */
    ...(featureId !== undefined && featureId !== ""
      ? [{ label: `feature ${featureId}`, root: join(sharedFeatureDirOf(projectId, featureId), "specs") }]
      : []),
    { label: `Agent × 项目 ${projectId}`, root: join(projectDir, "specs") },
  ];

  // 当前 feature（协议 §9）：只给路径提示，不注入 feature.json 正文（文件就是接口，agent 自己看）。
  if (featureId !== undefined && featureId !== "") {
    const fdir = sharedFeatureDirOf(projectId, featureId);
    sections.push(`## 当前 feature（需求）\n\n- id: ${featureId}\n- 目录：${fdir}（需求文档在 docs/、登记在 feature.json；用 ls/read 自己看）`);
    sources.push(fdir);
  }

  // 当前 Task（协议 §7）：只加载指针指向的这一个
  const ctx = { agentId, projectId };
  // 读侧穿透（协议 §3.7）：Task 文档在工作区里时读工作区那份。
  const taskDir = taskId !== undefined && taskId !== "" ? await resolveTaskDocDir(ctx, taskId, featureId) : undefined;
  let typeRules: string | undefined;
  if (taskDir !== undefined) {
    const taskMd = await readText(join(taskDir, "task.md"));
    const type = taskMd?.split("\n").find((line) => line.startsWith("类型："))?.slice("类型：".length).trim() ?? "";
    const taskLabel = basename(taskDir);
    await pushFile(`当前 Task · ${taskLabel}/AGENTS.md`, join(taskDir, "AGENTS.md"));
    await pushFile(`当前 Task · ${taskLabel}/task.md`, join(taskDir, "task.md"));
    if (type !== "") {
      typeRules = await resolveTypeRulesPath(agentId, projectId, type);
      if (typeRules !== undefined) await pushFile(`任务类型规则 · ${type}/AGENTS.md`, typeRules);
    }
    specRoots.push({ label: `Task ${taskLabel}`, root: join(taskDir, "specs") });
  }

  /*
   * 规范分级加载（Task 0064 · 2026-12-08 用户拍板）：
   * - `required !== false` → 注入**正文**（必读）；
   * - `required === false` → 只注入一行**索引**（标题 + 路径 + 大小），正文由 Agent 自己 read。
   *
   * 为什么：实测每轮注入 ≈126.5K 字符，其中与当前任务无关的占大头（一个后端任务也注入了
   * 24.1 KB 的前端规范）。必读控制在「协作纪律 + 当前 Task」这个量级上。
   * 按需项靠两类东西驱动：①类型规则里的「开工先读」清单 ②Task 的《收尾》里写「读了哪几份规范」。
   */
  const seenSpecs = new Map<string, string>();   // path → 先加载它的 label
  const onDemand: string[] = [];
  for (const { label, root } of specRoots) {
    for (const entry of await readSpecEntries(root)) {
      const claim = claimSpecPath(seenSpecs, entry.path, label);
      if (!claim.load) {
        /*
         * 同一份只处理一次（正文或索引行都算）。**label 不同别静默**（Task 0008 · reviewer 2026-12-23）：
         * 按 path 去重本身是对的，但它会让“两层配到了同一目录”这种配置错误无声无息——
         * 第一个 label 赢，没人知道第二层白加了。所以这里报一条，不阻断装配。
         */
        if (claim.conflictWith !== undefined) {
          void log.warn("assembly", "specRoots", "两层指向同一份规范，只加载先到的那一层", {
            details: { path: entry.path, loadedBy: claim.conflictWith, skippedBy: label },
          });
        }
        continue;
      }
      const topic = basename(resolve(entry.path, ".."));
      if (entry.required) {
        await pushFile(`规范 · ${label} · ${topic}`, entry.path);
        continue;
      }
      const bytes = await fileSizeOf(entry.path);
      const size = bytes === undefined ? "大小未知" : `${(bytes / 1024).toFixed(1)} KB`;
      onDemand.push(`- ${entry.id}（${label}）：${entry.path}（${size}）`);
    }
  }
  if (onDemand.length > 0) {
    /*
     * 按需规范**只给索引**。跑完一节必须能让 Agent 自己判断「这次要不要读」——
     * 所以带上路径与大小（大小是“值不值得读”的成本提示）。
     */
    sections.push(`## 按需规范索引（要用的自己 read）\n\n${onDemand.join("\n")}`);
  }

  // 项目仓库自己的规范：只读「项目目录本身」这一份（外部项目才有；不继承父目录）。
  const manifest = await readProjectManifest(agentId, projectId);
  if (manifest !== undefined) {
    await pushFile(`项目规范 · ${basename(manifest.path)}/AGENTS.md（项目目录，不继承父目录）`, join(manifest.path, "AGENTS.md"));
  }

  // 说明文件索引（只列在哪、有什么，不注入正文）
  const index = [
    ...(await layerIndex("Agent 本身", agentDir)),
    ...(await layerIndex("共享 workspace", sharedWorkspace)),
    ...(projectId !== "workspace" ? await layerIndex(`共享项目 ${projectId}`, sharedProject) : []),
    ...(await layerIndex(`Agent × 项目 ${projectId}`, projectDir)),
    ...(taskDir !== undefined ? await layerIndex(`当前 Task ${basename(taskDir)}`, taskDir) : []),
  ];

  const harnessSection = [
    "以下是用户与该项目的交互 harness（协作规范与资料），本次会话必须遵守；需要完整资料时按索引读取。",
    "",
    sections.join("\n\n"),
    "",
    "## 说明文件索引（按需读取，不常驻）",
    ...index,
  ].join("\n");

  /*
   * identity 占 preamble（Pi 默认“编码 agent”前言被身份取代）。
   * 第一行是 `agent.json` 的基本信息（Task 0004 · S1）：name / id / kind / description ——
   * 让模型先知道“我是谁”，identity.md 的详细说明排在它之后，**同在一个标签里**。
   * 边界：`agent.json` 不存在（或损坏、缺 name）→ 这一行整段跳过 + warn，**不阻断装配**；
   * **读失败也不得抛**：`readAgent` 会给旧字段做一次性写回，权限/磁盘问题会让它 reject，
   * 而装配是每轮每个会话的必经路径——这里一抛 = 会话起不来（reviewer 2026-12-22 指出）。
   * 吞掉但**留日志**（code/backend 2.9：catch 要么处理、要么升级为可观察）。
   * 只取这四个字段，`tools` 等权限设置不进 preamble。
   */
  let identityReadFailed = false;
  const definition = await readAgent(agentId).catch((error: unknown) => {
    identityReadFailed = true;
    void log.warn("assembly", "buildPromptParts", "读 agent.json 失败：身份基本信息跳过（不阻断装配）", {
      agentId,
      projectId,
      details: { message: error instanceof Error ? error.message : String(error) },
    });
    return undefined;
  });
  const identityLine = definition === undefined ? undefined : identityLineOf(definition);
  if (identityLine === undefined && !identityReadFailed) {
    void log.warn("assembly", "buildPromptParts",
      definition === undefined ? "agent.json 缺失：身份基本信息跳过（不阻断装配）" : "agent.json 缺 name：身份基本信息跳过",
      { agentId, projectId });
  }
  /*
   * 「你参与的小组」指针（Task 0004 · S2）：一行一个组，**只给 groupId + task 的 group.json 路径**，
   * **不给成员**（C491：只给指针不给副本，组一变就不漂）。
   * 数据源 = `listMyGroups`（与 `lifeos_group_list` 同一实现）；路径用 `resolveTaskDocDir` 还原（与 0006b P1 同一实现，不手拼）。
   * 无组 / 分片不存在 / 分片损坏 → 整段不出现（规则 4/6）。
   */
  const groupsSection = await groupsPointerOf(agentId, projectId);
  const identity = await readText(join(agentDir, "identity.md"));
  const identityBody = [identityLine, identity?.trim(), groupsSection]
    .filter((part): part is string => part !== undefined && part !== "")
    .join("\n\n");
  const customPrompt = identityBody === "" ? "" : `<lifeos_identity>\n${identityBody}\n</lifeos_identity>`;

  return { customPrompt, harnessSection, sources };
}

/**
 * `agent.json` → preamble 第一行（Task 0004 · S1）。格式**逐字**：
 * `你是 <name>（id: <id>；<kind 措辞>）。<description>`；
 * `description` 空 → 第二个句子整句省略（不留空行）；`kind` 措辞按 `agentKindOf`（唯一判据）：
 * `human` → 「用户实体」，其余（含缺省）→ 「AI Agent」。
 * `name` 不是非空字符串（坏文件）→ `undefined`，由调用方 warn——不往 prompt 里写 `你是 undefined`。
 */
function identityLineOf(definition: AgentDefinition): string | undefined {
  const name = typeof definition.name === "string" ? definition.name.trim() : "";
  if (name === "") return undefined;
  const kind = agentKindOf(definition) === "human" ? "用户实体" : "AI Agent";
  const head = `你是 ${name}（id: ${definition.id}；${kind}）。`;
  const description = typeof definition.description === "string" ? definition.description.trim() : "";
  return description === "" ? head : `${head}${description}`;
}

/**
 * 「你参与的小组」段（Task 0004 · S2）。一行一个组：`- <groupId> @ <相对家目录的 group.json 路径>`。
 * 只读索引（`listMyGroups`）、不扫全库；路径一律由 `resolveTaskDocDir` 还原，**不手拼**；
 * 不输出成员（成员读 group.json）。无组 / 分片不存在 / 找不到 task 目录 → `undefined`（整段不出现）。
 */
async function groupsPointerOf(agentId: string, projectId: string): Promise<string | undefined> {
  const { entries, shardExists } = await listMyGroups(agentId);
  if (!shardExists || entries.length === 0) return undefined;
  const home = resolveHome();
  const lines: string[] = [];
  for (const entry of entries) {
    // 用**条目自己的 projectId**（分片是全项目全局的）：用会话的 projectId 会让别的项目的组静默消失。
    const docDir = await resolveTaskDocDir({ agentId: entry.agentId, projectId: entry.projectId }, entry.taskId, entry.featureId);
    if (docDir === undefined) continue; // 目录不在了（已删/工作区未建）→ 不写半截指针
    lines.push(`- ${entry.groupId} @ ${relative(home, join(docDir, "group.json"))}`);
  }
  return lines.length === 0 ? undefined : `## 你参与的小组（路径相对 \`~/.lifeos\`）\n\n${lines.join("\n")}`;
}

/** 从 Pi 默认渲染结果中抽取具名段落（标签是 Pi 的公开契约："让后续能匹配更新"）。 */
export function extractRenderedSection(rendered: string, tag: string): string | undefined {
  return rendered.match(new RegExp(`<${tag}>\n([\\s\\S]*?)\n</${tag}>`))?.[1];
}

/**
 * 方案 E 的内联 extension（2026-10-18 用户拍板）：
 * - identity → customPrompt（替换 Pi 默认 preamble）；
 * - harness → 独立自定义区域 `lifeos_interaction_harness`；
 * - Pi 的 <tools>/<rules> 从默认渲染结果**原样回填**（不手写、跟随 Pi 更新）；<docs> 有意舍弃。
 */
export function createLifeOsPromptExtension(source: PromptPartsSource): InlineExtension {
  return {
    name: "lifeos-prompt",
    hidden: true,
    factory: (pi) => {
      pi.on("before_agent_start", async (event) => {
        // Task 可切换：每次 run 重新读当前 activeTaskId；固定 parts 用于离线测试/旧调用。
        const parts = typeof source === "function" ? await source() : source;
        const rendered = event.systemPrompt;      // 读在修改之前 = Pi 默认分支的渲染结果
        const tools = extractRenderedSection(rendered, "tools");
        const rules = extractRenderedSection(rendered, "rules");
        const options = event.systemPromptOptions;
        if (parts.customPrompt !== "") options.customPrompt = parts.customPrompt;
        options.sections = {
          ...options.sections,
          ...(tools !== undefined ? { tools } : {}),
          ...(rules !== undefined ? { rules } : {}),
          lifeos_interaction_harness: parts.harnessSection,
          // 身份段（Task 0014）：Pi 支持任意 tag 作为 sections 项（`core/system-prompt.ts:29-30`）；
          // 内容是 raw `<lifeos_current_speaker>` 串（与 customPrompt 的 `<lifeos_identity>` 同一写法）。
          ...(parts.speakerSection !== undefined && parts.speakerSection !== ""
            ? { lifeos_current_speaker: parts.speakerSection }
            : {}),
        };
      });
    },
  } satisfies InlineExtension;
}

/**
 * `read` 读图带路径（Task 0012 · P4 / 方案 A 的前提）。
 *
 * Pi 的 `read` 只回 `Read image file [image/png]`（`tools/read.ts:145`），**没有路径**——
 * 那么图片被淘汰后模型就指不回去。这里用 `tool_result` 事件把那一行换成
 * `screenshot <绝对路径> [<w>x<h>] <大小>`，图块本身不动。
 *
 * - 只处理 `toolName === "read"` 且结果里真有 image 块的情况；
 * - 绝对路径按 `ctx.cwd` 解析（读 tool 的入参可能是相对路径）；
 * - 不改 Pi 子模块，也不改会话文件。
 */
export function createLifeOsReadPathExtension(): InlineExtension {
  return {
    name: "lifeos-read-path",
    hidden: true,
    factory: (pi) => {
      pi.on("tool_result", (event, ctx) => {
        if (event.toolName !== "read") return;
        const blocks = event.content;
        if (!Array.isArray(blocks) || !blocks.some((block) => block.type === "image")) return;
        const rawPath = event.input?.path;
        if (typeof rawPath !== "string" || rawPath === "") return;
        const absolutePath = isAbsolute(rawPath) ? rawPath : resolve(ctx.cwd, rawPath);
        const image = blocks.find((block) => block.type === "image");
        if (image === undefined || image.type !== "image") return;
        const note = formatImageNote({ path: absolutePath, base64: image.data, mimeType: image.mimeType });
        const content = blocks.map((block) =>
          block.type === "text" && isImageNoteText(block.text) ? { type: "text" as const, text: note } : block);
        const first = content[0];
        // 图块前面必须有这条说明（Pi 也可能是纯 image 块开头）：没有文本块就插到最前
        const hasNote = content.some((block) => block.type === "text" && block.text === note);
        const withNote = hasNote ? content : [{ type: "text" as const, text: note }, ...(first === undefined ? [] : content)];
        // D7：**存储里不再带图**——文件本来就在磁盘上（read 读的就是它），
        // 只留引用行；当轮可见性由 context 钩子的重注入保证（P7）。
        return { content: withNote.filter((block) => block.type !== "image") };
      });
    },
  } satisfies InlineExtension;
}

/** 请求时重注入最近几张图片的引用（hermes `_MAX_KEEP_IMAGES` 的同类取值：3）。 */
const KEEP_REINJECTED_IMAGES = 3;

export function createLifeOsImageBudgetExtension(): InlineExtension {
  return {
    name: "lifeos-image-budget",
    hidden: true,
    factory: (pi) => {
      pi.on("context", async (event, ctx) => {
        const model = ctx.model ?? undefined;
        // D7：先重注入最近 3 张（刚读的图必须当轮在场），再跑预算兜底——
        // 重注入的结果就是"这次真正要发的 messages"，后面所有判断都基于它。
        const reinjected = await reinjectRecentImages(event.messages, KEEP_REINJECTED_IMAGES,
          {
            allowImages: model === undefined || model.input === undefined || model.input.includes("image"),
            // D7 之后重注入是「从磁盘读原图」，不再经过 Pi 的 processImage →
            // 这里必须显式把模型档位传下去，否则 `inputLimits.images.resize` 对读图路径无效。
            resize: model?.inputLimits?.images?.resize,
          });
        const handBack = (): { messages: typeof reinjected.messages } | undefined =>
          reinjected.changed ? { messages: reinjected.messages } : undefined;
        // 回合内自救（hermes `conversation_loop.py:3374-3395` 的 413→压缩→重试，搬到我们这层）：
        // pi 每次重试都会重跑本钩子，而**失败的 413 消息已经落盘**——扫到就当场记上界，
        // 紧接着解析到的预算就会更小，这一次重试自然发得更少。不动 pi 的重试循环。
        const providerId = model?.provider ?? "";
        if (providerId !== "") {
          const recent = ctx.sessionManager.getEntries().slice(-16);
          const rejected = recent.some((entry) => {
            const message = (entry as { message?: { role?: string; errorMessage?: string } }).message;
            return message?.role === "assistant"
              && typeof message.errorMessage === "string"
              && PAYLOAD_TOO_LARGE.test(message.errorMessage);
          });
          if (rejected) {
            const bodyBytes = imageBytesOf(reinjected.messages);
            if (bodyBytes > 0) {
              await recordObservedToFile(resolveHome(), { providerId, bodyBytes, outcome: "too_large" }).catch(() => undefined);
              void log.info("agent-host", "imageBudget", "上一次请求被判体积超限，本次收紧预算", { details: { providerId, bodyBytes } });
            }
          }
        }
        const limits = await readLimits(resolveHome());
        const applied = applyImageBudget(reinjected.messages, model, limits);
        // 没有上限来源（未声明的 provider）→ 不猜数字，只交回重注入结果
        if (applied === undefined) return handBack();
        const { budget, result } = applied;
        if (budget.undersized) {
          void log.warn("agent-host", "imageBudget", "请求体上限太小，淘汰无法回到安全区", {
            details: { limit: budget.limit, source: budget.source, triggerBytes: budget.triggerBytes },
          });
        }
        // 保护区内仍越硬线：说明单张图本身就超限（分档后仍可能），或模型没声明 resize 档位。
        // 只告警不改行为（R5 软偏好 + S1 硬线），但要能指向该补什么。
        if (result.droppedCount > 0 && result.keptImages < KEEP_REINJECTED_IMAGES) {
          void log.warn("agent-host", "imageBudget", "单张图片超过请求体预算，已连同最近图一起省略", {
            details: {
              dropped: result.droppedCount, keptImages: result.keptImages,
              bytesAfter: result.bytesAfter, hardBytes: budget.hardBytes,
              resize: model?.inputLimits?.images?.resize ?? null,
            },
          });
        }
        if (result.droppedCount === 0) return handBack();
        void log.info("agent-host", "imageBudget", "淘汰历史图片", {
          details: {
            dropped: result.droppedCount, keptImages: result.keptImages,
            bytesBefore: result.bytesBefore, bytesAfter: result.bytesAfter,
            triggerBytes: budget.triggerBytes, targetBytes: budget.targetBytes, source: budget.source,
          },
        });
        return { messages: result.messages };
      });
    },
  } satisfies InlineExtension;
}
