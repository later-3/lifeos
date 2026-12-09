/**
 * 暂存构建（Task 0002 · P1；任务书 §3 / §6）。
 *
 * 要守住的行为：`node scripts/build.mjs --out <目录>` 把产物写进那个目录，
 * 而**主路径（`dist/server.mjs`、`frontend/dist/index.html`）一次都不被写**——
 * 这是 P2 宿主「构建不影响在跑实例」的地基（设计 §1.2 的 I2、§3.2 的 W1）。
 *
 * 五组用例对应任务书 §6：
 *  - T1-1 参数解析（无参 / `--out x` / `--out` 缺值 / 多余参数）
 *  - T1-2 真跑一次 `--out`（产物存在 + 主路径 mtime 不变 + 摘要行可解析）
 *  - T1-3 同一份产物的同质性（缓存键、预缓存清单、入口分片存在）
 *  - T1-4 脏暂存目录拒绝
 *  - T1-5 后端失败 → 不跑前端段
 *
 * T1-1 / T1-4 / T1-5 是纯函数或注入假 builder；只有 T1-2/T1-3 真跑一次构建（L2，约 10 秒）。
 * L1：`node --test test/build-staging.test.mjs --test-name-pattern="T1-1|T1-4|T1-5"`
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { parseBuildArgs, planBuild, runBuild, validateStagingDir } from "../scripts/build-staging-core.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(REPO, "scripts", "build.mjs");
const MAIN_BACKEND = join(REPO, "dist", "server.mjs");
const MAIN_FRONTEND_HTML = join(REPO, "frontend", "dist", "index.html");

async function mtimeOrNull(path) {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return null;
  }
}

// ── T1-1 参数解析 ────────────────────────────────────────────────────────────

test("T1-1：无参数 = 今天的构建（写仓内主路径）", () => {
  const plan = planBuild({ argv: [], cwd: "/work/checkout", repoRoot: "/work/checkout" });
  assert.equal(plan.ok, true);
  assert.equal(plan.staging, false);
  assert.equal(plan.outDir, "/work/checkout");
  assert.equal(plan.targets.backendFile, join("/work/checkout", "dist", "server.mjs"));
  assert.equal(plan.targets.frontendDir, join("/work/checkout", "frontend", "dist"));
});

test("T1-1：--out 相对路径按调用时的 cwd 解析成绝对路径", () => {
  const plan = planBuild({ argv: ["--out", "tmp/next"], cwd: "/work/checkout", repoRoot: "/work/checkout" });
  assert.equal(plan.ok, true);
  assert.equal(plan.staging, true);
  assert.equal(plan.outDir, "/work/checkout/tmp/next");
  assert.equal(plan.targets.backendFile, join("/work/checkout/tmp/next", "dist", "server.mjs"));
  assert.equal(plan.targets.frontendDir, join("/work/checkout/tmp/next", "frontend", "dist"));
});

test("T1-1：--out 绝对路径原样使用", () => {
  const plan = planBuild({ argv: ["--out", "/var/tmp/lifeos-next"], cwd: "/work/checkout", repoRoot: "/work/checkout" });
  assert.equal(plan.ok, true);
  assert.equal(plan.outDir, "/var/tmp/lifeos-next");
});

test("T1-1：--out 缺值 → 拒绝并给一句原因", () => {
  const plan = planBuild({ argv: ["--out"], cwd: "/work/checkout", repoRoot: "/work/checkout" });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /--out/);
});

test("T1-1：--out 后面跟着另一个开关 → 视为缺值（不把 --foo 当目录）", () => {
  const parsed = parseBuildArgs(["--out", "--dry-run"]);
  assert.equal(parsed.ok, false);
  assert.match(parsed.reason, /--out/);
});

test("T1-1：多余参数 → 拒绝（不猜用户想要什么）", () => {
  const plan = planBuild({ argv: ["--out", "x", "extra"], cwd: "/work/checkout", repoRoot: "/work/checkout" });
  assert.equal(plan.ok, false);
  assert.match(plan.reason, /extra/);
});

// ── T1-4 脏暂存目录 ─────────────────────────────────────────────────────────

test("T1-4：<目录>/dist 已存在 → 拒绝，原因里带路径", () => {
  const plan = { staging: true, outDir: "/tmp/next", targets: { backendFile: "/tmp/next/dist/server.mjs", frontendDir: "/tmp/next/frontend/dist" } };
  const verdict = validateStagingDir(plan, { exists: (path) => path === join("/tmp/next", "dist") });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /\/tmp\/next\/dist/);
});

test("T1-4：<目录>/frontend/dist 已存在 → 拒绝", () => {
  const plan = { staging: true, outDir: "/tmp/next", targets: { backendFile: "/tmp/next/dist/server.mjs", frontendDir: "/tmp/next/frontend/dist" } };
  const verdict = validateStagingDir(plan, { exists: (path) => path === join("/tmp/next", "frontend", "dist") });
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /frontend\/dist/);
});

test("T1-4：干净的暂存目录放行；不带 --out 的默认构建不查脏（今天的覆盖行为不变）", () => {
  const staging = { staging: true, outDir: "/tmp/next", targets: { backendFile: "/tmp/next/dist/server.mjs", frontendDir: "/tmp/next/frontend/dist" } };
  assert.equal(validateStagingDir(staging, { exists: () => false }).ok, true);
  const normal = { staging: false, outDir: "/work/checkout", targets: { backendFile: "/work/checkout/dist/server.mjs", frontendDir: "/work/checkout/frontend/dist" } };
  const verdict = validateStagingDir(normal, { exists: () => true });
  assert.equal(verdict.ok, true);
});

// ── T1-5 后端失败 → 不跑前端 ─────────────────────────────────────────────────

const PLAN = { staging: true, outDir: "/tmp/next", targets: { backendFile: "/tmp/next/dist/server.mjs", frontendDir: "/tmp/next/frontend/dist" } };

test("T1-5：后端段失败 → 前端段一次都不跑，返回句级原因", async () => {
  let frontendCalls = 0;
  const result = await runBuild({
    plan: PLAN,
    buildBackend: async () => {
      throw new Error("esbuild 报错：找不到入口 src/main.ts");
    },
    buildFrontend: async () => {
      frontendCalls += 1;
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "backend");
  assert.equal(frontendCalls, 0);
  assert.match(result.error, /后端构建失败/);
  assert.match(result.error, /找不到入口/);
});

test("T1-5：前端段失败 → 非零结局，原因为前端", async () => {
  const result = await runBuild({
    plan: PLAN,
    buildBackend: async () => undefined,
    buildFrontend: async () => {
      throw new Error("vite 退出码 1");
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.stage, "frontend");
  assert.match(result.error, /前端构建失败/);
  assert.match(result.error, /vite 退出码 1/);
});

test("T1-5：两段都成功 → ok + 两个耗时都是有限数", async () => {
  const result = await runBuild({
    plan: PLAN,
    buildBackend: async () => undefined,
    buildFrontend: async () => undefined,
  });
  assert.equal(result.ok, true);
  assert.ok(Number.isFinite(result.backendMs) && result.backendMs >= 0);
  assert.ok(Number.isFinite(result.frontendMs) && result.frontendMs >= 0);
});

// ── T1-2 / T1-3 真跑一次构建（L2）───────────────────────────────────────────

test("T1-2/T1-3：--out 构建 → 产物在暂存目录、主路径 mtime 不变、摘要行合法；产物与今天同质", async () => {
  const before = {
    backend: await mtimeOrNull(MAIN_BACKEND),
    frontend: await mtimeOrNull(MAIN_FRONTEND_HTML),
  };

  const out = await mkdtemp(join(tmpdir(), "lifeos-build-staging-"));
  try {
    const run = spawnSync(process.execPath, [SCRIPT, "--out", out], {
      cwd: REPO,
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(run.status, 0, `构建失败：\n${run.stderr ?? ""}`);

    // ── T1-2：先验最重要的不变量——主路径一次都不被写（变异「--out 仍写主路径」时，先红在这里）──
    const after = {
      backend: await mtimeOrNull(MAIN_BACKEND),
      frontend: await mtimeOrNull(MAIN_FRONTEND_HTML),
    };
    assert.equal(after.backend, before.backend, "主路径 dist/server.mjs 被 --out 构建写了");
    assert.equal(after.frontend, before.frontend, "主路径 frontend/dist/index.html 被 --out 构建写了");

    const backendArtifact = join(out, "dist", "server.mjs");
    const frontendArtifact = join(out, "frontend", "dist", "index.html");
    assert.ok((await stat(backendArtifact)).size > 0, `缺产物：${backendArtifact}`);
    assert.ok((await stat(frontendArtifact)).size > 0, `缺产物：${frontendArtifact}`);

    const lastLine = (run.stdout ?? "").trim().split(/\r?\n/).at(-1);
    const summary = JSON.parse(lastLine);
    assert.equal(summary.ok, true);
    assert.equal(summary.out, out);
    assert.ok(Number.isFinite(summary.backendMs) && summary.backendMs >= 0, "backendMs 必须是实测数");
    assert.ok(Number.isFinite(summary.frontendMs) && summary.frontendMs >= 0, "frontendMs 必须是实测数");

    // ── T1-3 ──
    const sw = await readFile(join(out, "frontend", "dist", "sw.js"), "utf8");
    const cacheKey = sw.match(/lifeos-shell-([\w-]+)/);
    assert.ok(cacheKey !== null, "sw.js 缺 lifeos-shell-<buildId> 缓存键");
    const precacheMatch = sw.match(/const PRECACHE = (\[[^\]]*\]);/);
    assert.ok(precacheMatch !== null, "sw.js 缺注入后的预缓存清单");
    const precache = JSON.parse(precacheMatch[1]);
    assert.ok(precache.includes("/"), "预缓存清单缺壳（/）");
    assert.ok(precache.some((url) => url.startsWith("/assets/")), "预缓存清单缺首屏入口分片");
    assert.ok(!precache.some((url) => url.endsWith(".map")), "预缓存清单不得含 sourcemap");

    const html = await readFile(frontendArtifact, "utf8");
    const refs = [...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((match) => match[1]);
    assert.ok(refs.length > 0, "index.html 没有引用 /assets/ 入口");
    for (const ref of refs) {
      assert.ok(existsSync(join(out, "frontend", "dist", ref.slice(1))), `入口分片缺失：${ref}`);
    }
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});
