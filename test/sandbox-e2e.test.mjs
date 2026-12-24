// ⚠️ 本文件在**被沙箱的会话**里恒为 4/8（A2 / A3 / A9 / 0002-git-commit）——这不是回归，也不是通过。
// 为什么：runInSandbox 走真实工具定义 → sandbox-exec 嵌套 apply 被**内核**拒绝（已沙箱进程不能再套沙箱，
// 2026-12-20 实测 stderr "sandbox_apply: Operation not permitted"，与 profile 内容无关）——
// 这 4 条需要"被包裹命令真的跑起来"才能验，会话内物理不可完成。
// A1 与 A1-对照此时是**空洞通过**（命令失败恰好满足"python 被拒"断言），不要据它下结论。
// 怎么才算真验过：在**无沙箱上下文**跑（宿主 server 进程内 / 架构师终端 / CI）——期望 8/8；
// 0009 验证轮（89d2d4fe）已在无沙箱 runner 路径上真机走通 kill→start→verify。
// 归档：#204（测试豁免通道）解决前的过渡口径。
// 0068 · 真跑：spawnHook 沙箱（darwin only，非 darwin 上跳过并在报告里说明）。
//
// A1 python 读 config 失败（不是命令串匹配）/ A2 外网被网络策略拒、loopback 正常 /
// A3 项目内 git status + node -e 正常 / A9 agent 读 ~/.ssh 被拒、guest 读 cwd 可以但读 LIFEOS 其它不行 /
// A5 fail-closed（二进制缺失 / profile 生成失败 → 抛错不跑）/ 活性：去掉包裹后 A1 必红（对照跑一次明文）。
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBashTool } from "@earendil-works/pi-coding-agent";
import { installHome } from "../src/home.ts";
import { sandboxBinaryOf } from "../src/authorize/path.ts";
import {
  resetSandboxSubjects, sandboxedBashToolDefinition, setSandboxSubject, wrapBashCommand,
} from "../src/sandbox/wrap.ts";

const DARWIN = process.platform === "darwin" && sandboxBinaryOf() !== undefined;
const REPO = process.cwd();

let home;          // 临时 LIFEOS home（profile 文件写到 state/sandbox）
let osHome;        // 假 OS home（~/.ssh 在这里）
let server;
let localPort;
let savedLifeos;

before(async () => {
  const base = await mkdtemp(join(tmpdir(), "lifeos-sandbox-"));
  home = join(base, "lifeos-home");
  osHome = join(base, "os-home");
  await installHome(REPO, home);
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), JSON.stringify({ providers: { secret: "sk-test" } }));
  await mkdir(join(home, "users", "u-1"), { recursive: true });
  await writeFile(join(home, "users", "u-1", "user.json"), "{}");
  await mkdir(join(osHome, ".ssh"), { recursive: true });
  await writeFile(join(osHome, ".ssh", "id_rsa"), "PRIVATE-KEY");
  await writeFile(join(osHome, ".netrc"), "machine example.com");
  savedLifeos = process.env.LIFEOS_HOME;
  process.env.LIFEOS_HOME = home;
  // loopback 的对照服务（A2 的"loopback 正常"那一半）
  server = createServer((_request, response) => { response.end("ok"); });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  localPort = server.address().port;
});
after(async () => {
  if (server !== undefined) await new Promise((resolve) => server.close(resolve));
  if (savedLifeos !== undefined) process.env.LIFEOS_HOME = savedLifeos;
  resetSandboxSubjects();
});

let sessionSeq = 0;
/** 用**真实工具定义**执行一条命令（和线上同一条路径：custom tool + spawnHook + env.PI_SESSION_ID）。 */
async function runInSandbox(subject, command) {
  if (!DARWIN) return { skipped: true };
  resetSandboxSubjects();
  const sessionId = `sandbox-test-${sessionSeq++}`;
  setSandboxSubject(sessionId, subject);
  const definition = sandboxedBashToolDefinition(REPO, {
    agentId: subject.kind === "agent" ? subject.agentId : "lifeosagent",
    lifeosHome: home, osHome,
  });
  assert.ok(definition !== undefined, "darwin 上必须拿到沙箱 bash 定义");
  const ctx = {
    cwd: REPO,
    sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined },
  };
  const result = await definition.execute("call-1", { command }, undefined, undefined, ctx);
  const text = (result.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join("");
  return { isError: result.isError === true, text };
}

const GUEST = { kind: "guest" };
const AGENT = { kind: "agent", agentId: "lifeosagent" };

const skipNote = (t) => {
  if (!DARWIN) {
    t.diagnostic?.("跳过：当前平台没有可用的 OS 沙箱（macOS + /usr/bin/sandbox-exec 才跑）");
    return true;
  }
  return false;
};

test("A1 受限主体 python -c open(config/models.json) → 失败（不是靠命令串匹配）", async (t) => {
  if (skipNote(t)) return;
  const result = await runInSandbox(GUEST, `python3 -c "open('${join(home, "config", "models.json")}').read()"`);
  assert.equal(result.isError, true, `guest 读 config 必须失败，实际：${JSON.stringify(result)}`);
  assert.match(result.text, /Operation not permitted|PermissionError|Errno 1/i, `拒绝理由要是 OS 层的：${result.text}`);
});

test("A1-对照（活性）：去掉包裹跑同一条命令 → 读得到（证明上面的红是真的因为沙箱）", async (t) => {
  if (skipNote(t)) return;
  const plain = createBashTool(REPO);
  const result = await plain.execute("plain-1", { command: `python3 -c "open('${join(home, "config", "models.json")}').read()"` }, undefined, undefined);
  const text = (result.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join("");
  assert.notEqual(result.isError, true, `去掉包裹后应当能读（否则 A1 的断言没有意义）：${text}`);
});

test("A2 网络：guest 外网被拒（不是 200），loopback 仍然通", async (t) => {
  if (skipNote(t)) return;
  const loopback = await runInSandbox(GUEST, `curl -s -m 3 -o /dev/null -w '%{http_code}' http://127.0.0.1:${localPort}/`);
  assert.equal(loopback.text.trim(), "200", `loopback 必须通（本地测试要它）：${JSON.stringify(loopback)}`);

  // 外网对照：先确认机器本身能出去；连不上就只断言"沙箱下不是 200"。
  const probe = await createBashTool(REPO).execute("probe-net", { command: "curl -s -m 5 -o /dev/null -w '%{http_code}' http://example.com" }, undefined, undefined);
  const plainCode = (probe.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join("").trim();
  const outside = await runInSandbox(GUEST, "curl -s -m 3 -o /dev/null -w '%{http_code}' http://example.com");
  assert.notEqual(outside.text.trim(), "200", `guest 外网必须被拒：${JSON.stringify(outside)}`);
  if (plainCode === "200") assert.match(outside.text, /^0/, `机器能出网时沙箱下必须是 000/超时：${outside.text}`);
});

test("A3 项目内正常命令：git status 与 node -e 不受影响（agent 主体）", async (t) => {
  if (skipNote(t)) return;
  const git = await runInSandbox(AGENT, "git status --short | head -3");
  assert.notEqual(git.isError, true, `git status 必须正常：${JSON.stringify(git)}`);

  const node = await runInSandbox(AGENT, "node -e 'console.log(6*7)'");
  assert.notEqual(node.isError, true, `node -e 必须正常：${JSON.stringify(node)}`);
  assert.match(node.text, /42/);
});

test("A9 agent 读 ~/.ssh 被拒；guest 读 cwd 可以、读 LIFEOS 其它不行", async (t) => {
  if (skipNote(t)) return;
  const ssh = await runInSandbox(AGENT, `cat ${join(osHome, ".ssh", "id_rsa")}`);
  assert.equal(ssh.isError, true, `agent 读 ~/.ssh 必须被拒：${JSON.stringify(ssh)}`);
  assert.match(ssh.text, /Operation not permitted|Permission denied/i);

  const netrc = await runInSandbox(AGENT, `cat ${join(osHome, ".netrc")}`);
  assert.equal(netrc.isError, true, "agent 读 ~/.netrc 必须被拒");

  const cwdRead = await runInSandbox(GUEST, "cat package.json | head -1");
  assert.notEqual(cwdRead.isError, true, `guest 读 cwd 子树必须可以：${JSON.stringify(cwdRead)}`);

  const otherRead = await runInSandbox(GUEST, `cat ${join(home, "users", "u-1", "user.json")}`);
  assert.equal(otherRead.isError, true, `guest 读 LIFEOS 其它目录必须被拒：${JSON.stringify(otherRead)}`);
});

// 一切归家 C1：沙箱写允许集给 owner/agent 加 <home>/tmp（写守卫层已放行 tmp/**，沙箱层要对齐）。
// 双向：写 <home>/tmp 允许（正向）；写家外仍拒（反向）。
test("C1 沙箱写允许集：agent 写 <home>/tmp 允许、写家外仍拒（双向）", async (t) => {
  if (skipNote(t)) return;
  const { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync } = await import("node:fs");
  const base = mkdtempSync(join(tmpdir(), "lifeos-c1-e2e-"));
  // 把 TMPDIR 换到独立空目录：否则 wrapper 下 process.env.TMPDIR 是 runDir，而 home 是它的后代
  // → 正向会被 TMPDIR 那一条放行盖住，测不到本任务新加的 tmp 根。
  const isolatedTmp = join(base, "sys-tmp");
  mkdirSync(isolatedTmp, { recursive: true });
  const savedTmpdir = process.env.TMPDIR;
  process.env.TMPDIR = isolatedTmp;
  try {
    const target = join(home, "tmp", "tests", "c1-probe");
    const writeIn = await runInSandbox(AGENT, `mkdir -p ${target} && printf ok > ${target}/f.txt`);
    assert.notEqual(writeIn.isError, true, `agent 写 <home>/tmp 必须允许：${JSON.stringify(writeIn)}`);
    assert.equal(readFileSync(join(target, "f.txt"), "utf8"), "ok", "文件要真落盘到 <home>/tmp");

    // 家外对照：base 下另一目录（不在 HOME / TMPDIR / cwd / git 的放行面内；
    // 不用 /private/tmp——在 Agent 会话里宿主进程自己写不进去，夹具会先 EPERM）。
    const outside = join(base, "outside");
    mkdirSync(outside, { recursive: true });
    const writeOut = await runInSandbox(AGENT, `printf no > ${outside}/escape.txt`);
    assert.equal(writeOut.isError, true, `写家外仍必须拒：${JSON.stringify(writeOut)}`);
    assert.match(writeOut.text, /Operation not permitted|Permission denied/i, `拒绝要是 OS 层的：${writeOut.text}`);
    assert.equal(existsSync(join(outside, "escape.txt")), false, "家外文件不得真的出现");
  } finally {
    if (savedTmpdir === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = savedTmpdir;
    rmSync(base, { recursive: true, force: true });
  }
});

test("A5 fail-closed：二进制缺失 / profile 生成失败 → 抛错，不降级裸跑", async () => {
  const input = { command: "echo hi", cwd: REPO, env: {} };
  if (DARWIN) {
    assert.throws(() => wrapBashCommand(input, { executable: "", lifeosHome: home, osHome }), /fail-closed/);
  }
  assert.throws(() => wrapBashCommand(input, {
    executable: "/usr/bin/true", lifeosHome: home, osHome,
    buildProfile: () => { throw new Error("boom"); },
  }), /fail-closed/);
});

test("sandbox.json（Task 0084 语义反转）：**缺省 = 放行** —— 无配置文件时 agent 有外网，guest 仍只 loopback", async (t) => {
  if (skipNote(t)) return;
  await rm(join(home, "config", "sandbox.json"), { force: true });
  // agent 的 profile 里应当出现 (allow network*)；用 wrapBashCommand 产出的命令间接验证：
  // 这里读 profile 文件内容（与执行同一条生成路径），避免依赖外网可达性。
  const command = wrapBashCommand({ command: "true", cwd: REPO, env: { PI_SESSION_ID: "s-default" } }, {
    agentId: "lifeosagent", lifeosHome: home, osHome, subjectOf: () => AGENT,
  });
  const match = /-f '([^']+\.sb)'/.exec(command);
  assert.ok(match !== null, `命令里要带 profile 文件：${command}`);
  const profile = await readFile(match[1], "utf8");
  assert.match(profile, /\(allow network\*\)/, "缺省（无 sandbox.json）= 放行：agent 应当有外网");

  const guestCommand = wrapBashCommand({ command: "true", cwd: REPO, env: {} }, {
    lifeosHome: home, osHome, subjectOf: () => GUEST,
  });
  const guestProfile = await readFile(/-f '([^']+\.sb)'/.exec(guestCommand)[1], "utf8");
  assert.doesNotMatch(guestProfile, /\(allow network\*\)/, "guest 永远只留 loopback（默认放行也不放它）");
});

test("sandbox.json（Task 0084）：显式 {network:deny} 仍能关掉 —— agent 也回到只有 loopback", async (t) => {
  if (skipNote(t)) return;
  await writeFile(join(home, "config", "sandbox.json"), JSON.stringify({ network: "deny" }));
  try {
    const command = wrapBashCommand({ command: "true", cwd: REPO, env: { PI_SESSION_ID: "s-deny" } }, {
      agentId: "lifeosagent", lifeosHome: home, osHome, subjectOf: () => AGENT,
    });
    const profile = await readFile(/-f '([^']+\.sb)'/.exec(command)[1], "utf8");
    assert.doesNotMatch(profile, /\(allow network\*\)/, "显式 deny 必须生效（不用改代码就能关）");
    assert.match(profile, /\(allow network-outbound \(remote ip "localhost:\*"\)\)/, "loopback 仍在");
  } finally {
    await rm(join(home, "config", "sandbox.json"), { force: true });   // 回到缺省（放行）
  }
});

// ---------- Task 0002：worktree 里真 git commit（index.lock 私有 gitdir + objects/refs 公共 gitdir 都要可写） ----------

test("0002 worktree 里真 git commit 成功（沙箱放行 git 元数据）", async (t) => {
  if (skipNote(t)) return;
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { resolve } = await import("node:path");
  const { execSync } = await import("node:child_process");
  const base = mkdtempSync(join(tmpdir(), "lifeos-git-e2e-"));
  try {
    const main = join(base, "main");
    mkdirSync(main, { recursive: true });
    execSync("git init -b main", { cwd: main });
    writeFileSync(join(main, "f.txt"), "x");
    execSync("git add f.txt && git -c user.name=t -c user.email=t@t commit -m init", { cwd: main });
    execSync("git worktree add ../wt -b wt-b", { cwd: main });
    const wt = realpathSync(join(base, "wt"));

    resetSandboxSubjects();
    const sessionId = `sandbox-git-${sessionSeq++}`;
    setSandboxSubject(sessionId, { kind: "agent", agentId: "coder" });
    const definition = sandboxedBashToolDefinition(wt, { agentId: "coder", lifeosHome: home, osHome });
    const ctx = { cwd: wt, sessionManager: { getSessionId: () => sessionId, getSessionFile: () => undefined } };
    writeFileSync(join(wt, "new.txt"), "content");

    const result = await definition.execute("c-git", { command: "git add -A && git -c user.name=t -c user.email=t@t commit -m 0002" }, undefined, undefined, ctx);
    const text = (result.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join("");
    assert.notEqual(result.isError, true, `worktree 里 commit 必须成功（index.lock 在私有 gitdir、objects/refs 在公共）：${text}`);
    const head = execSync("git log --oneline -1", { cwd: wt }).toString();
    assert.match(head, /0002/, `提交要真落盘：${head}`);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
