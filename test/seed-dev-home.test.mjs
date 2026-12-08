// seed-dev-home.mjs 的静态自检 + --clean 冒烟（Task 0067）。
//
// 为什么用静态断言：这个脚本坏了两次（mkdirSync、cpSync 都没 import），
// 而它只在"起开发实例造数据"时才跑，平常没人执行 → 一坏能坏很久。
// 静态检查能一次抓住**同一类**问题，不依赖真实家目录。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, stat } from "node:fs/promises";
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
  const { stdout } = await run(process.execPath, [SCRIPT_PATH, "--clean"], {
    env: { ...process.env, LIFEOS_HOME: home },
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
