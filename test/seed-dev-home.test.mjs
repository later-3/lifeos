// seed-dev-home.mjs 的静态自检 + --clean 冒烟（Task 0067）。
//
// 为什么用静态断言：这个脚本坏了两次（mkdirSync、cpSync 都没 import），
// 而它只在"起开发实例造数据"时才跑，平常没人执行 → 一坏能坏很久。
// 静态检查能一次抓住**同一类**问题，不依赖真实家目录。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, readFile as readText, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const SCRIPT = new URL("../scripts/seed-dev-home.mjs", import.meta.url);
const SCRIPT_PATH = fileURLToPath(SCRIPT);
const run = promisify(execFile);

test("Q1 用到的每个 *Sync 都从 node:fs 引入了（缺一个就是运行时 ReferenceError）", async () => {
  const text = await readFile(SCRIPT, "utf8");
  const imported = new Set();
  for (const match of text.matchAll(/import \{([^}]+)\} from "node:fs";/g)) {
    for (const name of match[1].split(",")) {
      const trimmed = name.trim();
      if (trimmed !== "") imported.add(trimmed);
    }
  }
  const used = new Set([...text.matchAll(/\b(\w+Sync)\(/g)].map((match) => match[1]));
  const missing = [...used].filter((name) => !imported.has(name));
  assert.deepEqual(missing, [],
    `这些函数用了但没 import：${missing.join(", ")}（改前就踩过 mkdirSync 与 cpSync 两个）`);
});

test("Q2 --clean 在 ~/.lifeos-dev 形态的临时目录上真的删掉它（退出码 0）", async () => {
  // 脚本自带防呆：--clean 只认名字里带 .lifeos-dev 的路径（防误删真家目录）。
  const home = await mkdtemp(join(tmpdir(), ".lifeos-dev-test-"));
  await mkdir(join(home, "agents", "x"), { recursive: true });
  // C5：wrapper 把 TMPDIR 拨到 <真家目录>/tmp/tests/… → 夹具落在真家目录下，会被「不得指向真家目录」
  // 的前缀防呆（seed-dev-home.mjs:59）拒掉。给子进程一个合成 HOME，让「真家目录」= <合成 HOME>/.lifeos，
  // 保持用例本意（普通临时目录可用）；真家目录拒绝仍由 Q3/Q6 守。
  const fakeHome = await mkdtemp(join(tmpdir(), "lifeos-fake-home-"));
  const { stdout } = await run(process.execPath, [SCRIPT_PATH, "--clean"], {
    env: { ...process.env, HOME: fakeHome, LIFEOS_HOME: home },
  });
  assert.match(stdout, /已删除/, `--clean 要有可读回执，实际：${stdout}`);
  const exists = await stat(home).then(() => true, () => false);
  assert.equal(exists, false, "临时家目录应当已被删除");
});

test("Q3 【活性】拒绝把 LIFEOS_HOME 指向真实家目录", async () => {
  const real = join(process.env.HOME ?? "/root", ".lifeos");
  const error = await run(process.execPath, [SCRIPT_PATH, "architect"], {
    env: { ...process.env, LIFEOS_HOME: real },
  }).then(() => undefined, (failure) => failure);
  assert.ok(error !== undefined, "指向真家目录必须失败（development-harness §7.1）");
  assert.match(String(error.stderr ?? ""), /真实家目录/, `stderr 要说明原因，实际：${error.stderr}`);
});

/*
 * `--session`（Task 0004 · P4）：在**隔离**家目录里造一条带消息的会话。
 *
 * 为什么自检要落到"JSONL 能被解析 + 角色分布对"而不是"文件存在"：
 * 这两个契约测试（`test:mobile` 缓存段 / `test:ui`）要的是**渲染得出来**的会话。
 * 一个字段写错（缺 `session` 头、`message.role` 拼错）时文件照样存在，测试照样空跑 ——
 * 那正是这次要修掉的"缺数据段假绿"。
 */
const SEED_ID = "5eed0000-0004-4000-8000-000000000001";
const seededSessions = async (home) => {
  const dir = join(home, "agents", "lifeosagent", "projects", "workspace", "sessions");
  const names = await readdir(dir).catch(() => []);
  return names.filter((name) => name.endsWith(`_${SEED_ID}.jsonl`)).map((name) => join(dir, name));
};

test("Q4 --session 在空目录上先安装，再写入 ≥20 条消息（user/assistant/toolResult 齐全）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-seed-test-"));
  // C5：合成 HOME 避开 wrapper 把 TMPDIR 放进真家目录导致的「不得指向真家目录」误拒（详见 Q2 注）
  const fakeHome = await mkdtemp(join(tmpdir(), "lifeos-fake-home-"));
  const { stdout } = await run(process.execPath, [SCRIPT_PATH, "--session", "--home", home], { env: { ...process.env, HOME: fakeHome, LIFEOS_HOME: "" } });
  assert.match(stdout, /种子会话已写入/, `要有可读回执，实际：${stdout}`);
  const files = await seededSessions(home);
  assert.equal(files.length, 1, `应当只有一条种子会话，实际 ${files.length}`);
  const lines = (await readText(files[0], "utf8")).trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(lines[0].type, "session", "第一行必须是会话头（Pi v3）");
  assert.equal(lines[0].version, 3);
  assert.equal(lines[0].id, SEED_ID);
  const messages = lines.filter((line) => line.type === "message");
  const dialogue = messages.filter((entry) => entry.message.role !== "system");
  assert.ok(dialogue.length >= 20, `要 ≥20 条对话消息，实际 ${dialogue.length}`);
  const roles = dialogue.reduce((acc, entry) => ({ ...acc, [entry.message.role]: (acc[entry.message.role] ?? 0) + 1 }), {});
  assert.ok(roles.user > 0 && roles.assistant > 0, `user/assistant 必须都有：${JSON.stringify(roles)}`);
  assert.ok(roles.toolResult > 0, `至少一条 toolResult（工具块渲染路径）：${JSON.stringify(roles)}`);
  // 对话消息都要有可渲染的 content：空数组会让界面显示成"空消息"，测试就测不到东西
  for (const entry of dialogue) {
    assert.ok(Array.isArray(entry.message.content) && entry.message.content.length > 0, "content 不得为空");
  }
  /*
   * 首轮 system 条目：`test:ui` 的「请求里显示 system 分区」依赖它。
   * 键名必须是 `prompt-regions.ts` 认得的（preamble / lifeos_interaction_harness / tools），
   * 写错时那条 UI 断言会红成"产品没做"。
   */
  const system = messages.find((entry) => entry.message.role === "system");
  assert.ok(system !== undefined, "要有首轮 system 条目（sections 分区来源）");
  assert.ok(typeof system.message.sections?.preamble === "string" && typeof system.message.sections?.lifeos_interaction_harness === "string",
    `sections 要含 preamble 与 lifeos_interaction_harness：${JSON.stringify(system.message.sections)}`);
  // assistant 要带 usage：没有它，"块头带 token / 占窗口"只能红成产品缺陷
  const assistant = dialogue.find((entry) => entry.message.role === "assistant");
  assert.ok(typeof assistant.message.usage?.input === "number", "assistant 要带 usage（token 块头的来源）");
});

test("Q5 --session 可重复执行：跑两次仍只有一条种子会话（不留重复行）", async () => {
  const home = await mkdtemp(join(tmpdir(), "lifeos-seed-test-"));
  // C5：合成 HOME 避开 wrapper 把 TMPDIR 放进真家目录导致的「不得指向真家目录」误拒（详见 Q2 注）
  const fakeHome = await mkdtemp(join(tmpdir(), "lifeos-fake-home-"));
  await run(process.execPath, [SCRIPT_PATH, "--session", "--home", home], { env: { ...process.env, HOME: fakeHome, LIFEOS_HOME: "" } });
  await run(process.execPath, [SCRIPT_PATH, "--session", "--home", home], { env: { ...process.env, HOME: fakeHome, LIFEOS_HOME: "" } });
  assert.equal((await seededSessions(home)).length, 1, "重复执行不得新增第二条同 id 会话");
});

test("Q6 【活性】--session 也拒绝真实家目录（防误写用户数据）", async () => {
  const real = join(process.env.HOME ?? "/root", ".lifeos");
  const error = await run(process.execPath, [SCRIPT_PATH, "--session", "--home", real]).then(() => undefined, (failure) => failure);
  assert.ok(error !== undefined, "--session 指向真家目录必须失败");
  assert.match(String(error.stderr ?? ""), /真实家目录/, `stderr 要说明原因，实际：${error.stderr}`);
});
