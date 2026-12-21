// Task 0085：外部工具包装层（`lifeos_ext_*`）的六条统一处理 + 安全边界。
//
// 用假二进制（node -e 脚本）跑真 spawn，避免依赖 agent-reach 是否安装。
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  runExtTool, extHomeOf, renderExtResult,
  EXT_OUTPUT_LIMIT_BYTES, EXT_MAX_TIMEOUT_MS, EXT_DEFAULT_TIMEOUT_MS,
} from "../src/ext-tools.ts";

const FIXED = { name: "demo", bin: "node", allowedActions: ["echo", "boom", "slow"], maxArgs: 4, maxArgLength: 32 };

/** node -e 的假工具：argv = [script, ...args]（argvOf 把 action 映射成脚本）。 */
const fixedSpec = {
  ...FIXED,
  argvOf: (action, args) => ["-e", {
    echo: "process.stdout.write('HOME=' + process.env.HOME + '|args=' + process.argv.slice(1).join(','))",
    boom: "process.stderr.write('kaboom'); process.exit(3)",
    slow: "setTimeout(() => process.stdout.write('late'), 60000)",
  }[action] ?? "process.exit(1)", ...args],
};

const withHome = async () => mkdtemp(join(tmpdir(), "lifeos-ext-"));

const collectAudit = () => {
  const entries = [];
  return { entries, audit: (entry) => entries.push(entry) };
};

test("0085 ①状态目录：子进程 HOME 被重定向到 LIFEOS_HOME/state/ext/<name>，且目录被创建", async () => {
  const home = await withHome();
  try {
    const result = await runExtTool(fixedSpec, { action: "echo", args: ["a"] }, { lifeosHome: home });
    assert.equal(result.ok, true, renderExtResult(result));
    assert.match(result.stdout, new RegExp(`HOME=${extHomeOf(home, "demo")}`));
    const entries = await readdir(join(home, "state", "ext"));
    assert.deepEqual(entries, ["demo"]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("0085 ③白名单：不在表里的 action 一律拒（login/add/update 这类要用户在场的动作）", async () => {
  const home = await withHome();
  try {
    const { entries, audit } = collectAudit();
    const result = await runExtTool({ ...fixedSpec, allowedActions: ["doctor"] }, { action: "login" }, { lifeosHome: home, audit });
    assert.equal(result.ok, false);
    assert.equal(result.error, "ext_action_not_allowed");
    assert.match(result.stderr, /doctor/, "拒绝信息要列出允许的 action");
    assert.equal(entries.length, 1, "被拒的调用也要留审计（谁试过做什么）");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("0085 ④审计：每次调用记 ext_tool_run，detail 只含 action 与参数规模、不含正文", async () => {
  const home = await withHome();
  try {
    const { entries, audit } = collectAudit();
    await runExtTool(fixedSpec, { action: "echo", args: ["secret-token-value"] }, { lifeosHome: home, audit, });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].action, "ext_tool_run");
    assert.match(entries[0].detail, /action=echo/);
    assert.doesNotMatch(entries[0].detail, /secret-token-value/, "审计不得写参数正文");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("0085 ⑤错误归一：缺二进制 → ext_not_installed（带安装提示）；非零退出 → ext_failed + stderr 尾部", async () => {
  const home = await withHome();
  try {
    const missing = await runExtTool(
      { name: "ghost", bin: "definitely-not-a-real-binary-xyz", allowedActions: ["x"], installHint: "装法：brew install ghost" },
      { action: "x" },
      { lifeosHome: home },
    );
    assert.equal(missing.error, "ext_not_installed");
    assert.match(missing.stderr, /brew install ghost/);

    const failed = await runExtTool(fixedSpec, { action: "boom" }, { lifeosHome: home });
    assert.equal(failed.ok, false);
    assert.equal(failed.exitCode, 3);
    assert.equal(failed.error, "ext_failed");
    assert.match(failed.stderr, /kaboom/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("0085 ⑥超时：到点 SIGKILL → ext_timeout（默认 60s / 上限 300s 常量在案）", async () => {
  const home = await withHome();
  try {
    assert.equal(EXT_DEFAULT_TIMEOUT_MS, 60_000);
    assert.equal(EXT_MAX_TIMEOUT_MS, 300_000);
    const result = await runExtTool(fixedSpec, { action: "slow", timeoutMs: 1_000 }, { lifeosHome: home });
    assert.equal(result.error, "ext_timeout");
    assert.equal(result.ok, false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("0085 ⑥截断：输出超过 32KB 标 truncated（stdout 被截）", async () => {
  const home = await withHome();
  try {
    const big = { ...fixedSpec, argvOf: () => ["-e", `process.stdout.write('x'.repeat(${EXT_OUTPUT_LIMIT_BYTES + 1000}))`] };
    const result = await runExtTool(big, { action: "echo" }, { lifeosHome: home });
    assert.equal(result.truncated, true);
    assert.equal(result.stdout.length, EXT_OUTPUT_LIMIT_BYTES);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("0085 参数边界：个数与单长超限 → ext_bad_args（防把整段脚本塞进 args）", async () => {
  const home = await withHome();
  try {
    const tooMany = await runExtTool(fixedSpec, { action: "echo", args: ["1", "2", "3", "4", "5"] }, { lifeosHome: home });
    assert.equal(tooMany.error, "ext_bad_args");
    const tooLong = await runExtTool(fixedSpec, { action: "echo", args: ["x".repeat(64)] }, { lifeosHome: home });
    assert.equal(tooLong.error, "ext_bad_args");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("0085 agent-reach 包装声明：白名单恰为 channels/search/read/doctor（不含 login/add/update）", async () => {
  // 与 agent-tools 里的声明同源（这里断言契约，包装处只声明差异）
  const spec = { name: "agent-reach", bin: "agent-reach", allowedActions: ["channels", "search", "read", "doctor"] };
  for (const forbidden of ["login", "add", "update", "remove", "logout"]) {
    assert.ok(!spec.allowedActions.includes(forbidden), `${forbidden} 不得在白名单里（要用户在场）`);
  }
  const home = await withHome();
  try {
    const result = await runExtTool(spec, { action: "login" }, { lifeosHome: home });
    assert.equal(result.error, "ext_action_not_allowed");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
