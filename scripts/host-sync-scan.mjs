#!/usr/bin/env node
// 家目录扫描的外壳：host-sync.mjs 把本文件与 host-sync-core.mjs 一起传到对端 $HOME/.lifeos/tmp/host-sync-<pid>/ 后运行它，
// 所以对端**不需要**有仓库，也不需要知道排除表——排除表只在 host-sync-core.mjs 里定义一次（backend 2.7 的同一理由）。
//
//   node host-sync-scan.mjs --home /Users/xulater/.lifeos --json
//   node host-sync-scan.mjs --home /Users/xulater/.lifeos --paths-only --json   # 只验证排除表（不算 hash、不读内容）
//
// stdout **只有一份 JSON**（调用方按最后一行解析）：任何诊断都走 stderr——混进去会让对端抓不到索引。
import { createExclusionProfile, createInclusionProfile, MINIMAL_ONLY, scanHome } from "./host-sync-core.mjs";

const argv = process.argv.slice(2);
const flag = (name) => {
  const index = argv.indexOf(`--${name}`);
  return index === -1 ? undefined : argv[index + 1];
};
const onlyFlags = argv.reduce((list, arg, index) => (arg === "--only" && argv[index + 1] !== undefined ? [...list, argv[index + 1]] : list), []);
const profile = createExclusionProfile({
  lite: argv.includes("--lite"),
  extra: argv.reduce((list, arg, index) => (arg === "--exclude-extra" && argv[index + 1] !== undefined ? [...list, argv[index + 1]] : list), []),
});
const inclusion = createInclusionProfile({ only: argv.includes("--minimal") ? [...MINIMAL_ONLY, ...onlyFlags] : onlyFlags });

const root = flag("home") ?? process.env.LIFEOS_HOME;
if (root === undefined || root === "") {
  console.error("host-sync-scan：需要 --home <家目录>（或 LIFEOS_HOME）");
  process.exit(2);
}

const started = Date.now();
try {
  const scan = await scanHome(root, { hash: !argv.includes("--paths-only"), exclusion: profile, inclusion });
  process.stdout.write(`${JSON.stringify({ root: scan.root, stats: { ...scan.stats, exclusion: profile.patterns, only: inclusion.patterns }, files: scan.files, ms: Date.now() - started })}\n`);
} catch (err) {
  console.error(`host-sync-scan 失败：${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
