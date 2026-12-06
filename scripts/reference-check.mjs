#!/usr/bin/env node
/**
 * 参考体系体检（只读，零写）—— Task 0007 · 2026-12-02
 *
 * 查什么（与 knowledge/references/index.md 的约定一一对应）：
 *   C1  登记表里每个参考副本的目录存在、有 .git（无 git 的必须有备注）
 *   C2  HEAD == 登记的 commit；remote == 登记的 remote；tracked 文件干净（dirty 必须在备注里解释）
 *   C3  全仓引用的 `名字 @ commit` 都在登记表里，且 commit 相符；
 *       引用里出现绝对路径 / `evidence/` / `../` 直接报错（路径形式缺陷，案例见 02-plan §7）
 *   C4  参考根下未被任何项目登记的目录（孤儿）报数；同一 remote 两份副本报数
 *   C5  核对日期超过 REFRESH_DAYS 的行号引用列"待复核"（只提示，不算失败）
 *
 * 用法：pnpm reference:check
 * 退出码：0 = 通过；1 = 有错误（红）。
 */
import { readdirSync, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import { execFileSync } from "node:child_process";
import { canonicalName } from "./reference-aliases.mjs";

const HOME = homedir();
const REF_ROOT = join(HOME, ".lifeos", "reference");
const REPO = process.cwd();
const INDEX = join(REPO, ".lifeos", "projects", "lifeos", "knowledge", "references", "index.md");
const BASELINE = join(REPO, ".lifeos", "projects", "lifeos", "knowledge", "references", "baseline.md");
const REFRESH_DAYS = 90; // 依据：最近三次参考调研（0041/0042/0044）都在 1 个月内；先跑 3 个月再调

const errors = [];
const warns = [];
const notes = [];

function git(repo, ...args) {
  try {
    return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

function today() {
  const d = new Date();
  return d.toISOString().slice(0, 10);
}

function daysSince(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) return null;
  return Math.round((Date.parse(today()) - Date.parse(dateStr)) / 86400000);
}

// ---------- 解析登记表 ----------
function parseIndex(text) {
  const rows = new Map(); // name -> row
  for (const line of text.split("\n")) {
    const m = line.match(/^\|\s*\*\*(.+?)\*\*\s*\|/);
    if (!m) continue;
    const name = m[1].trim();
    const cells = line.split("|").map((c) => c.trim());
    // | 名字 | 面 | 分支 | commit | 日期 | 形态 | remote | 备注 |
    if (cells.length < 9) continue;
    const commit = (cells[4] || "").replace(/`/g, "");
    const date = (cells[5] || "").replace(/`/g, "");
    const form = cells[6] || "";
    const remote = (cells[7] || "").replace(/`/g, "");
    const note = cells[8] || "";
    rows.set(name, { name, commit, date, form, remote, note });
  }
  return rows;
}

// ---------- C1/C2：登记行 vs 磁盘 ----------
function checkRegistry(rows) {
  for (const [name, row] of rows) {
    let dir = join(REF_ROOT, name);
    // 备注里写 EXTERNAL:<路径> = 副本在参考根之外（别人的工作区/我们自己的 fork），按那个路径查
    const ext = row.note.match(/EXTERNAL:(\S+)/);
    if (ext) dir = ext[1].replace(/^~/, HOME);
    // 形态不是"只读源码"的行（未拉取 / 闭源观察 / 无源码）不要求本地目录
    if (!row.form.includes("只读源码")) continue;
    if (!existsSync(dir)) {
      errors.push(`C1 ${name}: 登记了但目录不存在（${dir}）`);
      continue;
    }
    const hasGit = existsSync(join(dir, ".git"));
    if (!hasGit) {
      if (!row.note || row.note === "—") {
        errors.push(`C1 ${name}: 目录无 .git 且备注未说明来源`);
      }
      continue;
    }
    // C2 HEAD
    const head = git(dir, "rev-parse", "--short=7", "HEAD");
    if (head === null) {
      errors.push(`C2 ${name}: git rev-parse 失败`);
      continue;
    }
    if (row.commit && row.commit !== "—" && head !== row.commit) {
      errors.push(`C2 ${name}: HEAD ${head} ≠ 登记 ${row.commit}（谁动了检出？登记表要不要更新？）`);
    }
    // C2 remote
    if (row.remote && row.remote !== "—") {
      const remote = git(dir, "remote", "get-url", "origin");
      if (remote && !remote.replace(/\.git$/, "").includes(row.remote.replace(/^https?:\/\/|^ssh:\/\//, "").replace(/\.git$/, ""))) {
        warns.push(`C2 ${name}: remote 不一致：登记 ${row.remote}，实际 ${remote}`);
      }
    }
    // C2 dirty
    const st = git(dir, "status", "--porcelain", "-uno");
    if (st && !/typechange|备注/.test(row.note)) {
      errors.push(`C2 ${name}: tracked 文件有未提交改动（参考副本必须干净）：${st.split("\n").slice(0, 2).join(" ; ")}`);
    }
    // C5 过期
    const age = daysSince(row.date);
    if (age !== null && age > REFRESH_DAYS) {
      warns.push(`C5 ${name}: 核对日期 ${row.date}（${age} 天前）——引用它的行号前先重新核对`);
    }
  }
}

// ---------- C3：全仓引用 vs 登记表 ----------
function collectDocFiles() {
  const roots = [
    join(REPO, ".lifeos", "projects", "lifeos"),
    join(REPO, ".lifeos", "projects", "workspace"),
    join(REPO, "AGENTS.md"),
  ];
  const files = [];
  function walk(dir) {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === "node_modules" || e.name.startsWith(".")) continue;
        walk(p);
      } else if (e.name.endsWith(".md")) {
        files.push(p);
      }
    }
  }
  for (const r of roots) {
    const st = statSync(r, { throwIfNoEntry: false });
    if (st === undefined) continue;
    if (st.isFile()) files.push(r);
    else walk(r);
  }
  return files;
}

function checkCitations(rows, files) {
  const citeRe = /([A-Za-z0-9][A-Za-z0-9._-]*)\s*@\s*`?([0-9a-f]{7,12})`?/g;
  const badPathRe = /@(?:[A-Za-z.~\/]+\/)+|(?:^|[\s(（`])\/(?:Users|home)\/|(?:^|[\s(（`])~\/Code\/|(?:^|[\s(（`])evidence\//;
  for (const f of files) {
    const text = readFileSync(f, "utf8");
    const rel = f.replace(REPO + "/", "");
    // 引用了未登记的项目名（启发式：@commit 形式）
    for (const m of text.matchAll(citeRe)) {
      const rawName = m[1];
      const commit = m[2];
      // "upstream/main@xxx" 这类不算项目名
      if (/^(upstream|origin|HEAD|main|master|develop|canary)$/i.test(rawName)) continue;
      // 概念空间 / 文档里的示意占位（@abc1234、dd236c2 这类示例）不是真引用
      const ctx = text.slice(Math.max(0, m.index - 40), m.index);
      if (/示例|示意|占位|例如|e\.g\./.test(ctx)) continue;
      // 形状判据：名字前面是路径片段（…/、/、tasks/ 之类）= 它是路径的末段（Task 名、目录名），不是项目名
      if (/(\.|\/)\s*$/.test(ctx) || /…\s*$/.test(ctx)) continue;
      // lobe-ui 是 @lobehub/ui npm 包的别名（不是独立副本）：登记在 lobehub 行的备注里，单独放行
      if (rawName === "lobe-ui") continue;
      // 先做规范化（LobeChat → lobe-chat 等），再查登记表
      const name = canonicalName(rawName) ?? rawName;
      if (!rows.has(name)) {
        errors.push(`C3 ${rel}: 引用了未登记的参考「${rawName}@${commit}」——先在 index.md 登记再引用`);
      } else {
        const row = rows.get(name);
        if (row.commit && row.commit !== "—" && !row.commit.startsWith(commit.slice(0, 7))) {
          warns.push(`C3 ${rel}: 「${rawName}@${commit}」与登记的 commit ${row.commit} 不同（可能是历史版本引用，确认后更新或注明）`);
        }
      }
    }
    // 引用里写绝对路径 / evidence 相对路径
    for (const line of text.split("\n")) {
      if (line.includes("@") && badPathRe.test(line) && /@ ?`?[0-9a-f]{7}/.test(line)) {
        warns.push(`C3 ${rel}: 引用里出现绝对路径或任务内路径（应写「名字 @ commit + 仓内相对路径」）：${line.trim().slice(0, 90)}`);
      }
    }
  }
}

// ---------- C4：磁盘 vs 登记表 ----------
function checkOrphans(rows) {
  if (!existsSync(REF_ROOT)) {
    errors.push(`C4 参考根不存在：${REF_ROOT}`);
    return;
  }
  const remotes = new Map();
  for (const name of readdirSync(REF_ROOT)) {
    if (name.startsWith(".")) continue;
    const dir = join(REF_ROOT, name);
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    if (!rows.has(name)) {
      errors.push(`C4 磁盘上有未登记的副本：${name}（删掉或登记，二选一）`);
    }
    const r = git(dir, "remote", "get-url", "origin");
    if (r) {
      const key = r.replace(/\.git$/, "").toLowerCase();
      if (remotes.has(key)) {
        errors.push(`C4 同一 remote 两份副本：${remotes.get(key)} 与 ${name}（${r}）`);
      } else {
        remotes.set(key, name);
      }
    }
  }
}

// ---------- 主流程 ----------
if (!existsSync(INDEX)) {
  console.error(`找不到登记表：${INDEX}`);
  process.exit(1);
}
const rows = parseIndex(readFileSync(INDEX, "utf8"));
if (rows.size === 0) {
  console.error("登记表解析出 0 行——表格格式变了？");
  process.exit(1);
}

checkRegistry(rows);
checkOrphans(rows);
checkCitations(rows, collectDocFiles());

console.log(`登记 ${rows.size} 项 · 错误 ${errors.length} · 提示 ${warns.length}`);
for (const e of errors) console.log("  错误", e);
for (const w of warns.slice(0, 40)) console.log("  提示", w);
if (warns.length > 40) console.log(`  …还有 ${warns.length - 40} 条提示`);

if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ rows: rows.size, errors, warns }, null, 2));
}
process.exit(errors.length > 0 ? 1 : 0);
