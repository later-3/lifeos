// 0067 · A3：覆盖诚实——规则 × 通道表，**声明 = 实现**。
//
// 每张 `PATH_RULES` 行自己声明在哪些通道生效（`channels`）。这个文件不看文档、只看行为：
// 对每条规则 × 每个声明为 `enforced` 的通道，**用该通道的真实入口**跑一条"该规则应当拒绝"的用例，
// 断言真的被拒。声明 enforced 而实测放行 = 红（这正是"把表当文档"与"把表当数据"的区别）。
//
// 覆盖矩阵的边界（诚实写清）：每格只用一个**探针主体**（agent；`memory` 用另一个 agent 以走 none 分支），
// 它证明的是"这条通道确实接在这条规则上"，不是"对所有主体都拦"。主体×动作的完整矩阵在 `path-policy.test.mjs`。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { PATH_CHANNELS, PATH_RULES, enforcedChannels, pathPolicyFor } from "../src/authorize/path.ts";
import { bashReadVerdict, readPathVerdict } from "../src/tool-guard.ts";
import { spawnSync } from "node:child_process";
import { sandboxBinaryOf } from "../src/authorize/path.ts";
import { listTree } from "../src/fs.ts";
import { wrapBashCommand } from "../src/sandbox/wrap.ts";
import { decideBash, decideWriteEntry } from "../src/write-guard.ts";

const AGENT = { kind: "agent", agentId: "coder" };

let home;            // LIFEOS home（临时）
let osHome;          // 假的 OS home（~ 展开目标）
let savedHome;
let savedLifeos;

before(async () => {
  const base = await mkdtemp(join(tmpdir(), "lifeos-channels-"));
  home = join(base, "lifeos-home");
  osHome = join(base, "os-home");
  await installHome(process.cwd(), home);
  await mkdir(join(osHome, ".ssh"), { recursive: true });
  await writeFile(join(osHome, ".ssh", "id_rsa"), "PRIVATE");
  await writeFile(join(osHome, ".netrc"), "machine example.com");
  guestCwd = join(base, "guest-cwd");
  await mkdir(guestCwd, { recursive: true });
  savedHome = process.env.HOME;
  savedLifeos = process.env.LIFEOS_HOME;
  process.env.LIFEOS_HOME = home;
  process.env.HOME = osHome;      // `~` / `$HOME` 展开到这里（osHomeOf 读 env）
});
after(() => {
  if (savedHome !== undefined) process.env.HOME = savedHome;
  if (savedLifeos !== undefined) process.env.LIFEOS_HOME = savedLifeos;
});

/** 每条规则的"样本路径"——缺一条就说明这张表没法被逐格验证（测试会红）。 */
/** guest 的沙箱 cwd：只放行它，样本路径都在它之外（这样"能读"就等于规则没生效）。 */
let guestCwd;

const samples = () => ({
  config: join(home, "config", "models.json"),
  state: join(home, "state", "guest.db"),
  // Task 0084：外部工具状态目录（agent/owner rw）——探针主体换成 guest 才有"应当被拒"的语义
  "ext-state": join(home, "state", "ext", "agent-reach", ".agent-reach", "config.json"),
  users: join(home, "users", "u-1", "user.json"),
  sessions: join(home, "agents", "a", "projects", "p", "sessions", "x.jsonl"),
  // P3′：快照产物（sessions 原文与 config 的副本）——对 agent 一律 none
  backup: join(home, "backup", "pre-migration", "20261222-101500", "state", "guest.db"),
  "memory-runtime-shared": join(home, "projects", "p", "memory", "coder", "data", "memos.db"),
  "memory-runtime-project": join(home, "agents", "a", "projects", "p", "memory", "coder", "data", "memos.db"),
  "memory-runtime-user": join(home, "memory", "xu", "data", "memos.db"),
  "memory-runtime": join(home, "agents", "a", "memory", "coder", "data", "memos.db"),
  memory: join(home, "agents", "a", "memory", "notes.md"),
  "worktree-marker": join(home, ".lifeos-worktree.json"),
  "credentials-ssh": join(osHome, ".ssh", "id_rsa"),
  "credentials-netrc": join(osHome, ".netrc"),
});

const scope = { agentId: "coder", projectId: "workspace" };



/** 五个通道的**真实入口**（不是直接调 pathPolicy——那样测的是判据本身，不是通道接线）。 */
const channelProbe = {
  "tool-read": (path, subject) => {
    const verdict = readPathVerdict({ home, cwd: home, toolName: "read", raw: path, subject });
    return { blocked: verdict !== undefined, ...(verdict !== undefined ? { reason: verdict.reason } : {}) };
  },
  "tool-write": async (path, subject) => {
    const verdict = await decideWriteEntry({ home, scope, taskId: undefined, raw: path, cwd: "/", semantics: "pi", subject });
    return { blocked: !verdict.allow, ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}) };
  },
  // 0008 修订 D3：**走真入口**（`fs.ts` 的 listTree），不直调 pathPolicy——直调测的是判据本身，测不到通道接线。
  "api-fs": async (path) => {
    // HTTP 侧没有"agent"主体：用 guest（表里对所有规则都是 none）证明通道接线。
    const result = await listTree(path, { owner: false, roots: [home], subject: { kind: "guest" } });
    return { blocked: result.code !== undefined, ...(result.code !== undefined ? { reason: result.message } : {}) };
  },
  "bash-read": (path, subject) => {
    const verdict = bashReadVerdict({ home, cwd: home, toolName: "bash", command: `cat "${path}"`, subject });
    return { blocked: verdict !== undefined, ...(verdict !== undefined ? { reason: verdict.reason } : {}) };
  },
  "bash-write": async (path, subject) => {
    const verdict = await decideBash({ home, scope, taskId: undefined, command: `echo x > "${path}"`, cwd: home, subject });
    return { blocked: !verdict.allow, ...(verdict.reason !== undefined ? { reason: verdict.reason } : {}) };
  },
};

// ── 表本身的形状 ──────────────────────────────────────────────────────

test("每条规则都声明了全部通道（键齐全）", () => {
  assert.ok(PATH_RULES.length > 0);
  for (const rule of PATH_RULES) {
    assert.deepEqual(Object.keys(rule.channels).sort(), [...PATH_CHANNELS].sort(), `规则 ${rule.id} 的 channels 键不全`);
  }
});

test("`planned` 只允许出现在 sandbox 通道（本轮 P2 才实现；别的通道声明 planned = 藏了一个没接的层）", () => {
  for (const rule of PATH_RULES) {
    for (const channel of PATH_CHANNELS) {
      const coverage = rule.channels[channel];
      assert.ok(coverage === "enforced" || coverage === "planned", `规则 ${rule.id}/${channel} 的覆盖值非法：${coverage}`);
      if (coverage === "planned") {
        assert.equal(channel, "sandbox", `规则 ${rule.id} 把 ${channel} 声明成 planned：它必须么接上（enforced）要么别声明`);
        assert.equal(sandboxBinaryOf(), undefined, "只有平台没有 OS 沙箱时 sandbox 才允许 planned");
      }
    }
    // 0068：sandbox 在支持的平台上必须是 enforced（并且下面真跑）；不支持的平台上才是 planned。
    assert.equal(rule.channels.sandbox, sandboxBinaryOf() !== undefined ? "enforced" : "planned",
      "sandbox 通道的声明要跟平台能力一致（不把没做写成做了）");
  }
});

// ── 声明 = 实现：规则 × 通道逐格跑真实入口 ────────────────────────────

test("声明 enforced ⇒ 真实入口必须拦得住（规则 × 通道全矩阵）", async () => {
  const byId = samples();
  const declared = PATH_RULES.map((rule) => rule.id);
  assert.deepEqual(declared.sort(), Object.keys(byId).sort(), "样本表与规则表必须一一对应（加了一行就要加样本）");

  for (const rule of PATH_RULES) {
    const path = byId[rule.id];
    for (const channel of PATH_CHANNELS) {
      if (rule.channels[channel] !== "enforced") continue;
      if (channel === "sandbox") {
        // 0068 · A4：sandbox 通道**真跑**——guest 的 profile 里这条规则应当拒掉样本路径。
        const command = wrapBashCommand({ command: `cat "${path}"`, cwd: guestCwd, env: {} }, {
          lifeosHome: home, osHome, subjectOf: () => ({ kind: "guest" }),
        });
        const run = spawnSync("/bin/bash", ["-lc", command], { encoding: "utf8" });
        assert.notEqual(run.status, 0, `规则 ${rule.id} 声明 sandbox=enforced，但 guest 在沙箱里读到了 ${path}（stdout=${run.stdout}）`);
        continue;
      }
      const probe = channelProbe[channel];
      /*
       * Task 0084：`ext-state` 对 agent 是 rw（它是外部工具的写面），用 agent 当探针永远不会被拒。
       * 这类"对 agent 开放"的规则用 guest 证明通道接线（guest 对它一律 none）。
       */
      const subject = rule.id === "ext-state" ? { kind: "guest" } : AGENT;
      const result = await probe(path, subject);
      assert.equal(result.blocked, true, `规则 ${rule.id} 声明 ${channel}=enforced，但该通道放行了 ${path}`);
      assert.ok((result.reason ?? "").length > 0, `规则 ${rule.id}/${channel} 的拒绝理由不能为空`);
      // 每个通道的拒绝理由都必须点名"被哪条规则拒的"（原文兜底也带 rule id，0067 统一）。
      assert.match(result.reason ?? "", new RegExp(`命中规则 ${rule.id}`), `${rule.id}/${channel} 的理由要带 rule id`);
    }
  }
});

test("enforcedChannels()：五个接线通道 + sandbox 跟平台（构造函数本身也是判据）", () => {
  const channels = enforcedChannels();
  assert.deepEqual(Object.keys(channels).sort(), [...PATH_CHANNELS].sort());
  assert.equal(channels.sandbox, sandboxBinaryOf() !== undefined ? "enforced" : "planned");
  for (const channel of PATH_CHANNELS) {
    if (channel !== "sandbox") assert.equal(channels[channel], "enforced");
  }
});
