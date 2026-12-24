// 0068 · A8：`PATH_RULES` → sandbox profile 的一致性（纯函数层，不需要真跑 sandbox）。
//
// 断言的是"同一张表两个执行层"这件事本身：
// - 每条规则对该主体**被拒的读/写**在 profile 里都有对应的 deny（带 rule id）；
// - **加一行规则 → profile 里多一条**（与 P1 的"加一行即生效"同款判据）；
// - 顺序：宽 allow 在该层所有 deny 之前（seatbelt 后匹配者胜，反了整层失效）；
// - 网络三态：deny（只有 loopback）/ allow（agent 才有 `(allow network*)`）/ guest 永远没有。
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { PATH_RULES, enforcedChannels } from "../src/authorize/path.ts";
import { buildSandboxProfile, sandboxProfileKey } from "../src/sandbox/profile.ts";

const LIFEOS = "/fake/lifeos";
const OS_HOME = "/fake/os-home";
const CWD = "/fake/lifeos/agents/coder/projects/p/features/f/tasks/0001/repo";

const profileOf = (subject, extra = {}) => buildSandboxProfile({
  subject, cwd: CWD, network: "deny", lifeosHome: LIFEOS, osHome: OS_HOME,
  ...(subject.kind === "agent" ? { agentId: subject.agentId } : {}),
  ...extra,
});

const lines = (text) => text.split("\n");
const denyLinesOf = (text) => lines(text).filter((line) => line.includes('(with message "lifeos-sandbox:'));

test("A8 每条规则的 deny 都出现在对应主体的 profile 里（带 rule id）", () => {
  const guest = profileOf({ kind: "guest" });
  const agent = profileOf({ kind: "agent", agentId: "coder" });
  const owner = profileOf({ kind: "owner" });
  const all = [guest, agent, owner].join("\n");

  for (const rule of PATH_RULES) {
    // 至少"某个主体"被这条规则拒过（否则这条规则在沙箱层没有任何表达，等于没翻）
    assert.match(all, new RegExp(`lifeos-sandbox:${rule.id}`), `规则 ${rule.id} 没有出现在任何主体的 profile 里`);
  }

  // 具体到主体：agent 被 config/state/users/sessions/凭据 拒
  for (const ruleId of ["config", "state", "users", "sessions", "credentials-ssh", "credentials-netrc"]) {
    assert.match(agent, new RegExp(`lifeos-sandbox:${ruleId}`), `agent 的 profile 缺少 ${ruleId} 的 deny`);
  }
  // owner：sessions 对所有人 none（含主人），凭据按表 owner rw → 不 deny
  assert.match(owner, /lifeos-sandbox:sessions/, "owner 也必须拒 sessions（表里 none）");
  assert.doesNotMatch(owner, /lifeos-sandbox:credentials-ssh/, "owner 对凭据是 rw，不该 deny");
  // guest：LIFEOS 整块拒 + 只放行 cwd；凭据也拒
  assert.match(guest, /\(deny file-read\* \(subpath "\/fake\/lifeos"\)\)/);
  assert.match(guest, /\(allow file-read\* \(subpath "\/fake\/lifeos\/agents\/coder\/projects\/p\/features\/f\/tasks\/0001\/repo"\)\)/);
  assert.match(guest, /lifeos-sandbox:credentials-ssh/);
});

test("A8 加一行规则 → profile 里多一条 deny（'加一行即生效'的沙箱版）", () => {
  const extraRule = {
    id: "probe-extra", pattern: "state/probe/**",
    allow: { owner: "none", agent: "none", guest: "none", none: "none" },
    channels: enforcedChannels(), why: "A8 注入用",
  };
  const before = profileOf({ kind: "agent", agentId: "coder" });
  const after = profileOf({ kind: "agent", agentId: "coder" }, { rules: [...PATH_RULES, extraRule] });
  assert.equal(denyLinesOf(after).length, denyLinesOf(before).length + 2,
    "多一行规则应多两条 deny（读 + 写）");
  assert.match(after, /lifeos-sandbox:probe-extra/);
  assert.doesNotMatch(before, /probe-extra/);
});

test("A8 deny 顺序：宽 allow 在该层所有 deny 之前", () => {
  for (const subject of [{ kind: "guest" }, { kind: "agent", agentId: "coder" }, { kind: "owner" }]) {
    const text = profileOf(subject);
    const allLines = lines(text);
    const allowRead = allLines.indexOf("(allow file-read*)");
    const firstDenyRead = allLines.findIndex((line) => line.includes("(deny file-read*"));
    assert.ok(allowRead !== -1, "essentials 里必须有 (allow file-read*)");
    assert.ok(allowRead < firstDenyRead, `宽 allow 必须出现在 deny 之前（${subject.kind}）`);

    // 写：allow-only —— 每条 file-write* allow 都在写 deny 之前
    const writeAllows = allLines.map((line, index) => (line.startsWith("(allow file-write*") ? index : -1)).filter((index) => index >= 0);
    const writeDenies = allLines.map((line, index) => (line.includes("(deny file-write*") ? index : -1)).filter((index) => index >= 0);
    assert.ok(writeAllows.length > 0, "写层必须有 allow-only 的允许项");
    if (writeDenies.length > 0) {
      assert.ok(Math.max(...writeAllows) < Math.min(...writeDenies), `写 allow 必须全在写 deny 之前（${subject.kind}）`);
    }
  }
});

test("A8 guest 的读边界：整块拒 LIFEOS 在前、放行 cwd 在后（后 allow 覆盖前 deny）", () => {
  const text = profileOf({ kind: "guest" });
  const all = lines(text);
  const denyHome = all.indexOf(`(deny file-read* (subpath "${LIFEOS}"))`);
  const allowCwd = all.findIndex((line) => line.startsWith("(allow file-read* (subpath") && line.includes(CWD));
  assert.ok(denyHome !== -1 && allowCwd !== -1, "guest profile 要同时有 整块 deny 与 cwd allow");
  assert.ok(denyHome < allowCwd, "cwd 的 allow 必须在整块 deny 之后才能覆盖它");
});

test("A8 写允许集：cwd + 自己的层 + TMPDIR（agent）；guest 只有 cwd + TMPDIR", () => {
  const agent = profileOf({ kind: "agent", agentId: "coder" });
  assert.match(agent, new RegExp(`\\(allow file-write\\* \\(subpath "${join(LIFEOS, "agents", "coder")}"\\)\\)`));
  assert.match(agent, new RegExp(`\\(allow file-write\\* \\(subpath "${CWD}"\\)\\)`));

  const guest = profileOf({ kind: "guest" });
  assert.doesNotMatch(guest, new RegExp(`agents/coder"\\)\\)`), "guest 不该拿到别人的层");
  assert.match(guest, new RegExp(`\\(allow file-write\\* \\(subpath "${CWD}"\\)\\)`));
});

test("A8 网络：deny=只有 loopback；allow=agent/owner 才有 (allow network*)；guest 永远没有", () => {
  const guestDeny = profileOf({ kind: "guest" });
  assert.match(guestDeny, /\(allow network-outbound \(remote ip "localhost:\*"\)\)/);
  assert.doesNotMatch(guestDeny, /\(allow network\*\)/);

  const agentDeny = profileOf({ kind: "agent", agentId: "coder" });
  assert.doesNotMatch(agentDeny, /\(allow network\*\)/, "默认 deny：agent 也不放外网");

  const agentAllow = profileOf({ kind: "agent", agentId: "coder" }, { network: "allow" });
  assert.match(agentAllow, /\(allow network\*\)/);

  const guestAllow = profileOf({ kind: "guest" }, { network: "allow" });
  assert.doesNotMatch(guestAllow, /\(allow network\*\)/, "guest 即使 config 开了也只留 loopback");
});

test("profile 文件键：同输入同键（缓存不会互相串）", () => {
  const input = { subject: { kind: "agent", agentId: "coder" }, cwd: CWD, network: "deny", lifeosHome: LIFEOS, osHome: OS_HOME };
  assert.equal(sandboxProfileKey(input), sandboxProfileKey({ ...input }));
  assert.notEqual(sandboxProfileKey(input), sandboxProfileKey({ ...input, network: "allow" }));
  assert.notEqual(sandboxProfileKey(input), sandboxProfileKey({ ...input, cwd: "/fake/other" }));
});

// ---------- Task 0002：仓库 git 元数据的写放行（index.lock 在私有 gitdir；objects/refs 在公共） ----------

import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { execSync } from "node:child_process";

/** 真 git 夹具：main 仓 + worktree（worktree 的 .git 是文件 → 私有 gitdir + commondir → 公共）。 */
function gitFixture() {
  const base = mkdtempSync(join(tmpdir(), "lifeos-gitdirs-"));
  const main = join(base, "main");
  mkdirSync(main, { recursive: true });
  execSync("git init -b main", { cwd: main });
  writeFileSync(join(main, "f.txt"), "x");
  execSync("git add f.txt && git -c user.name=t -c user.email=t@t commit -m init", { cwd: main });
  execSync("git worktree add ../wt -b wt-b", { cwd: main });
  const wt = realpathSync(join(base, "wt"));
  // 私有 gitdir 不猜名字——从 worktree 的 .git 文件里读真实路径
  const pointer = readFileSync(join(wt, ".git"), "utf8").split("\n").find((line) => line.startsWith("gitdir:"));
  const wtPrivate = realpathSync(resolve(wt, pointer.slice("gitdir:".length).trim()));
  return {
    base,
    main,
    mainGit: realpathSync(join(main, ".git")),
    wt,
    wtPrivate,
  };
}

const gitProfileOf = (cwd) => buildSandboxProfile({
  subject: { kind: "agent", agentId: "coder" }, cwd, network: "deny",
  lifeosHome: "/fake/lifeos", osHome: "/fake/os-home", agentId: "coder",
});

test("0002 cwd 在 worktree 里 → profile 含私有 + 公共 gitdir 两条写允许", () => {
  const fx = gitFixture();
  try {
    const profile = gitProfileOf(fx.wt);
    assert.ok(profile.includes(`(allow file-write* (subpath "${fx.wtPrivate}"))`),
      "私有 gitdir（index.lock 在这里）必须在写白名单");
    assert.ok(profile.includes(`(allow file-write* (subpath "${fx.mainGit}"))`),
      "公共 gitdir（objects/refs 在这里）必须在写白名单");
  } finally { rmSync(fx.base, { recursive: true, force: true }); }
});

test("0002 cwd 在普通仓库（.git 是目录）→ 写允许恰一条（私有=公共去重）", () => {
  const fx = gitFixture();
  try {
    const profile = gitProfileOf(fx.main);
    const hits = profile.split("\n").filter((line) => line.includes(`(subpath "${fx.mainGit}")`));
    assert.ok(hits.some((line) => line.startsWith("(allow file-write*")), "普通仓 .git 目录也要在写白名单");
    assert.equal(hits.filter((line) => line.startsWith("(allow file-write*")).length, 1, "私有=公共，去重后恰一条");
  } finally { rmSync(fx.base, { recursive: true, force: true }); }
});

test("0002 cwd 不在任何 git 仓库 → profile 不含任何 .git 写条目（保持现状）", () => {
  // C5：wrapper 把 TMPDIR 拨到 <home>/tmp/tests/…，而家目录本身是 git 仓 → mkdtemp(tmpdir())
  // 造出的目录不再是「非 git 目录」（gitDirsOf 沿文件系统向上走到 ~/.lifeos/.git）。
  // 夹具改成无 .git 祖先的固定虚拟路径（同下方「0002 补」的 /fake/not-a-repo）。
  const plain = "/fake/lifeos-nogit";
  const profile = gitProfileOf(plain);
  const writeLines = profile.split("\n").filter((line) => line.startsWith("(allow file-write*"));
  assert.equal(writeLines.filter((line) => line.includes(".git")).length, 0,
    `非 git 目录不得出现 .git 写条目：${JSON.stringify(writeLines)}`);
});

test("0002 反向：写主区仍被拒——写允许集不含 LIFEOS 根与项目仓根之外的主区路径", () => {
  const fx = gitFixture();
  try {
    // C5：原来传 fx.main 当 cwd，而 cwd 恒在写白名单里——旧夹具只靠 /var 与 /private/var 的
    // 路径串差异碰巧通过；wrapper 把 TMPDIR 拨到 ~/.lifeos 下（无 symlink）后暴露。
    // 按用例本意（主仓根是「工作区之外」）用 worktree 当 cwd：主仓根不可写、只有 .git 元数据放行。
    const profile = gitProfileOf(fx.wt);
    const writeLines = profile.split("\n").filter((line) => line.startsWith("(allow file-write*"));
    // git 放行只到 .git 目录（realpath 后），不含 LIFEOS 根、不含 main 仓根（工作区之外的主区文件仍拒）
    assert.equal(writeLines.some((line) => line.includes(`(subpath "/fake/lifeos")`)), false, "LIFEOS 根不在写白名单");
    assert.equal(writeLines.some((line) => line.includes(`(subpath "${realpathSync(fx.main)}")`)), false,
      "主仓根（工作区之外）不在写白名单——只有 .git 元数据被放行");
  } finally { rmSync(fx.base, { recursive: true, force: true }); }
});

test("0002 补：LIFEOS_HOME 本身是 git 仓（home worktree 宿主）→ agent/owner 的 profile 放行其 .git；guest 不放", () => {
  // LIFEOS_HOME 指向真 git 仓（测试用 gitFixture 的 main 冒充），home worktree 的提交写它的 .git
  const fx = gitFixture();
  try {
    const agentProfile = buildSandboxProfile({
      subject: { kind: "agent", agentId: "coder" }, cwd: "/fake/not-a-repo", network: "deny",
      lifeosHome: fx.main, osHome: "/fake/os-home", agentId: "coder",
    });
    assert.ok(agentProfile.includes(`(allow file-write* (subpath "${fx.mainGit}"))`),
      "home worktree 的提交写 ~/.lifeos/.git——必须放行（0081 验收：home 与 repo 都能 commit）");
    const guestProfile = buildSandboxProfile({
      subject: { kind: "guest" }, cwd: "/fake/not-a-repo", network: "deny",
      lifeosHome: fx.main, osHome: "/fake/os-home",
    });
    const guestWriteLines = guestProfile.split("\n").filter((line) => line.startsWith("(allow file-write*"));
    assert.equal(guestWriteLines.some((line) => line.includes(fx.mainGit)), false,
      "guest 不得写宿主仓元数据（写主区/宿主仓的反向断言）");
  } finally { rmSync(fx.base, { recursive: true, force: true }); }
});

// ---------- Task 0006/0007：Chromium 生命线（srt essentials 全量对照 + .ips 崩溃报告） ----------

 test("0006/0007 essentials：六条多进程生命线都在 profile 里", () => {
  const profile = buildSandboxProfile({
    subject: { kind: "agent", agentId: "coder" }, cwd: CWD, network: "deny",
    lifeosHome: LIFEOS, osHome: OS_HOME, agentId: "coder",
  });
  for (const line of [
    "(allow process-exec)",
    "(allow process-fork)",
    "(allow process-info* (target same-sandbox))",
    "(allow mach-priv-task-port (target same-sandbox))",
    "(allow ipc-posix-shm)",
    "(allow user-preference-read)",
  ]) {
    assert.ok(profile.includes(line), `essentials 缺少 ${line}（Chromium 多进程必需——0007）`);
  }
});

test("0006/0007 essentials：IOKit/信号量/crashpad 生命线都在 profile 里", () => {
  const profile = buildSandboxProfile({
    subject: { kind: "agent", agentId: "coder" }, cwd: CWD, network: "deny",
    lifeosHome: LIFEOS, osHome: OS_HOME, agentId: "coder",
  });
  // .ips 实证：chrome-headless-shell SEGV_ACCERR at 0x10 崩在 IOKit 内部（+iokit-open 缺）——
  // srt macos-sandbox-utils.ts:554-561 同款三类；ipc-posix-sem 同 :551；sysctl-write（V8）同 :598-601。
  for (const line of [
    "(allow ipc-posix-sem)",
    '(allow sysctl-write (sysctl-name "kern.tcsm_enable"))',
    "(allow iokit-get-properties)",
    '(iokit-registry-entry-class "IOSurfaceRootUserClient")',
    '(iokit-registry-entry-class "RootDomainUserClient")',
    '(iokit-user-client-class "IOSurfaceSendRight")',
    // mach-register：自加（证据：full-chromium crashpad bootstrap_check_in Permission denied 1100）
    "(allow mach-register)",
    // srt :648-653 的 /dev 设备 ioctl
    '(allow file-ioctl (literal "/dev/zero"))',
    '(allow file-ioctl (literal "/dev/urandom"))',
  ]) {
    assert.ok(profile.includes(line), `essentials 缺少 ${line}`);
  }
});

test("0006/0007 essentials：新加条目不碰 file-read*/file-write*/network 通配（防夹带放宽）", () => {
  const profile = buildSandboxProfile({
    subject: { kind: "agent", agentId: "coder" }, cwd: CWD, network: "deny",
    lifeosHome: LIFEOS, osHome: OS_HOME, agentId: "coder",
  });
  // 新加的每一行都必须是进程/IPC/IOKit 机制类，不得出现新的读/写/网络放行
  const additions = profile.split("\n").filter((l) =>
    l.includes("iokit") || l.includes("mach-register") || l.includes("ipc-posix-sem") ||
    l.includes("sysctl-write") || l.includes("user-preference-read") || l.includes("distributed-notification"));
  assert.ok(additions.length >= 6, `新加条目应 ≥6 行，实际 ${additions.length}`);
  for (const line of additions) {
    assert.ok(!/\(allow file-(read|write)\*/.test(line) && !/\(allow network/.test(line),
      `新加条目夹带了文件/网络放行：${line}`);
  }
  // 整个 profile 里 file-read*/file-write* 的放行行数与 deny 行数：deny ≥ allow（读层靠 deny 表收口）
  const allowRW = profile.split("\n").filter((l) => /^\(allow file-(read|write)\*/.test(l.trim())).length;
  const denyRW = profile.split("\n").filter((l) => /^\(deny file-(read|write)\*/.test(l.trim())).length;
  assert.ok(allowRW >= 2, `基础读写放行应在（file-read* + TMPDIR 等），实际 ${allowRW}`);
  assert.ok(denyRW >= 1, `规则层 deny 表应在，实际 ${denyRW}`);
});

// ---------- Task 0083：unix socket 放行（Chrome ProcessSingleton 的 SingletonSocket） ----------

test("0083：三条 unix socket 规则在 profile 里（TMPDIR 限定形态）", () => {
  const profile = buildSandboxProfile({
    subject: { kind: "agent", agentId: "coder" }, cwd: CWD, network: "deny",
    lifeosHome: LIFEOS, osHome: OS_HOME, agentId: "coder",
  });
  for (const line of [
    "(allow network-bind (local unix-socket (subpath",
    "(allow network-inbound (local unix-socket (subpath",
    "(allow network-outbound (remote unix-socket (subpath",
  ]) {
    assert.ok(profile.includes(line), `缺 unix socket 规则：${line}…（Chrome ProcessSingleton 必需——0083）`);
  }
  // TMPDIR 限定：规则里出现的是 TMPDIR 的 realpath（canonical=realpathSync，/var → /private/var），不是通配
  const tmp = realpathSync((process.env.TMPDIR ?? "/tmp").replace(/\/+$/, ""));
  assert.ok(profile.includes(`unix-socket (subpath "${tmp}`), `unix socket 放行应限定在 TMPDIR 子路径（realpath=${tmp}）`);
});

test("0083 不放水：unix 放行不含 network*；guest 主体（deny 网络）也没有外网通配", () => {
  for (const subject of [
    { kind: "agent", agentId: "coder" },
    { kind: "guest" },
  ]) {
    const profile = buildSandboxProfile({
      subject, cwd: CWD, network: "deny",
      lifeosHome: LIFEOS, osHome: OS_HOME, agentId: subject.kind === "agent" ? "coder" : undefined,
    });
    const unixLines = profile.split("\n").filter((l) => l.includes("unix-socket"));
    assert.ok(unixLines.length >= 3, `unix 规则应 ≥3 行，实际 ${unixLines.length}`);
    for (const line of unixLines) {
      assert.ok(!line.includes("(allow network*)"), `unix 放行夹带了 network*：${line}`);
      assert.ok(line.includes("(subpath"), `unix 放行必须带路径限定：${line}`);
    }
    assert.ok(!profile.includes("(allow network*)"), `${subject.kind} 主体不应有外网通配`);
  }
});


// ---------- Task 0084：外部工具状态目录进写允许集 ----------

test("0084：agent 主体的写允许集包含 LIFEOS 家目录下的 state/ext（外部工具的 HOME）", () => {
  const profile = buildSandboxProfile({
    subject: { kind: "agent", agentId: "coder" }, cwd: CWD, network: "allow",
    lifeosHome: LIFEOS, osHome: OS_HOME, agentId: "coder",
  });
  assert.ok(profile.includes(join(LIFEOS, "state", "ext")), "agent 的写允许集要含 state/ext");
});

test("0084：guest 主体的写允许集不含 state/ext（guest 用不了外部工具状态）", () => {
  const profile = buildSandboxProfile({
    subject: { kind: "guest" }, cwd: CWD, network: "allow",
    lifeosHome: LIFEOS, osHome: OS_HOME,
  });
  // 注意：guest 的 profile 里会**出现** state/ext 字符串（那是 deny 规则的 regex）。
  // 要断言的是"没有 allow file-write* 指向它"。
  const allowLine = `(allow file-write* (subpath "${join(LIFEOS, "state", "ext")}"))`;
  assert.ok(!profile.includes(allowLine), "guest 不得写 state/ext");
});

test("0086 P1-b：写白名单按沙箱主体（subject.agentId），不按会话属主（input.agentId）", () => {
  // 反例形状：创建者/主体 = architect，而会话属主 = coder（lifeos_schedule_other 之后可能出现）
  const profile = buildSandboxProfile({
    subject: { kind: "agent", agentId: "architect" }, cwd: CWD, network: "deny",
    lifeosHome: LIFEOS, osHome: OS_HOME, agentId: "coder",
  });
  assert.ok(profile.includes(`agents/architect`), "主体自己的 agents 目录要可写");
  assert.ok(
    !profile.includes(`(allow file-write* (subpath "${LIFEOS}/agents/coder"))`),
    "会话属主的 agents 目录不得因为它而放行（否则创建者能写受害者目录）",
  );
});
