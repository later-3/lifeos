/**
 * readme-studio `--clean` 的删除范围（一切归家 C2c · feat f-qaw5zxw33ft5 · R4 检视 P2-1 回归）。
 *
 * 契约（`scripts/readme-studio/AGENTS.md:45`、`02-design.md` #7、`phases/P1` 关键契约）：
 * `--clean` 删**整个 purpose 目录** `<home>/tmp/readme-studio`（含前几天日目录），不是只删今天的日目录。
 * 这里从真实 CLI 入口跑一次进程（quality-norms §1：CLI = 跑一次进程）。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

test("T-C2c-5 readme-studio --clean 删整个 purpose 目录（跨日一起清），不碰同级其它 purpose", () => {
  const home = mkdtempSync(join(tmpdir(), "lifeos-readme-clean-"));
  try {
    const purpose = join(home, "tmp", "readme-studio");
    const oldDay = join(purpose, "20261223", "hero", "video");
    const today = join(purpose, "20261224", "hero", "keys");
    const other = join(home, "tmp", "other-purpose", "20261224");
    mkdirSync(oldDay, { recursive: true });
    mkdirSync(today, { recursive: true });
    mkdirSync(other, { recursive: true });
    writeFileSync(join(oldDay, "old.webm"), "old");
    writeFileSync(join(today, "01.png"), "new");
    writeFileSync(join(other, "keep.txt"), "keep");

    const res = spawnSync(process.execPath, [join(ROOT, "scripts/readme-studio/run.mjs"), "--clean"], {
      cwd: ROOT,
      env: { ...process.env, LIFEOS_HOME: home },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `--clean 退出码应为 0：${res.stderr}`);
    assert.match(res.stdout, /已清理/);
    assert.equal(existsSync(purpose), false, "整个 purpose 目录应被删（含前几天的日目录）");
    assert.equal(existsSync(join(other, "keep.txt")), true, "同级其它 purpose 不能被碰");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
