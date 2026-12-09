#!/usr/bin/env node
/**
 * 真机 Web Vitals 汇总（Task 0004 · P2；02-design §2）。
 *
 * 读 `~/.lifeos/logs/frontend-<日期>.jsonl`（尊重 `LIFEOS_HOME`，开发实例也能读），
 * 过滤 `module === "vitals"`，按指标打印 n / p50 / p95 / max。**只读**，不写任何文件。
 *
 * 用法：
 *   pnpm vitals:report            # 最近 1 天（= 今天）
 *   pnpm vitals:report --days 7   # 最近 7 天（含今天）
 *   LIFEOS_HOME=~/.lifeos-dev/0004 pnpm vitals:report
 *
 * ## 为什么 p50/p95 用 nearest-rank，不插值
 *
 * 样本量是"几十次访问"级，插值会在两个样本之间造出一个**不存在的**数（例如 p95=133.7ms
 * 而样本里只有 120 与 148）。nearest-rank 永远返回真实观测到的值，读的人能对上。
 * 定义：排序后取第 `ceil(p/100 × n)` 个（从 1 起），n=1 时 p50/p95 都是那一个值。
 *
 * ## 为什么按文件日期筛，不按行内 ts
 *
 * 日志本来就按**本地日期**分文件（`src/logging.ts` 的 `localDate`），按文件名筛与"打开哪几个文件"
 * 是同一个判断，不会出现"读了昨天文件但只取今天行"这种两套口径。跨天页面在 pagehide 时写下的行
 * 落在它写下的那天，这正是我们想要的归日。
 */
import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** 参与汇总的指标（顺序即输出顺序）。`kind` 只影响表头单位。 */
const METRICS = [
  { key: "lcp", label: "LCP" },
  { key: "cls", label: "CLS" },
  { key: "inpApprox", label: "INP≈" },
  { key: "ttfb", label: "TTFB" },
  { key: "fid", label: "FID" },
];

const localDateOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** nearest-rank 分位数；空数组返回 undefined（**不编 0**）。 */
export function percentileOf(values, percent) {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((percent / 100) * sorted.length));
  return sorted[Math.min(rank - 1, sorted.length - 1)];
}

/** 从一批 JSONL 文件里取出 vitals 行（坏行跳过，与 `session-rows` 同一条纪律：不补造）。 */
export async function vitalsRowsOf(files) {
  const rows = [];
  for (const file of files) {
    const text = await readFile(file, "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.module !== "vitals") continue;
      rows.push(row);
    }
  }
  return rows;
}

/** 最近 `days` 天（含今天）的 frontend 日志文件，按日期升序。 */
export async function filesOf(home, days, now = new Date()) {
  const dir = join(home, "logs");
  const names = await readdir(dir).catch(() => []);
  const earliest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - (days - 1));
  const from = localDateOf(earliest);
  const matched = [];
  for (const name of names) {
    const match = /^frontend-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name);
    if (match === null) continue;
    if (match[1] < from) continue;
    matched.push({ date: match[1], path: join(dir, name) });
  }
  return matched.sort((a, b) => (a.date < b.date ? -1 : 1));
}

/** 汇总：每个指标的 n / p50 / p95 / max（缺测的样本不参与，不按 0 计）。 */
export function summarize(rows) {
  return METRICS.map(({ key, label }) => {
    const values = rows
      .map((row) => row?.details?.[key])
      .filter((value) => typeof value === "number" && Number.isFinite(value));
    return {
      key, label, n: values.length,
      p50: percentileOf(values, 50),
      p95: percentileOf(values, 95),
      max: values.length === 0 ? undefined : Math.max(...values),
    };
  });
}

const fmt = (value) => (value === undefined ? "—" : String(value));

/** 渲染成给人看的表格（纯函数，测试直接断言字符串）。 */
export function renderReport({ days, from, to, rows, byHost }) {
  const lines = [];
  lines.push(`Web Vitals · 最近 ${days} 天（${from}${from === to ? "" : ` → ${to}`}）· ${rows.length} 条 vitals 行`);
  if (rows.length === 0) {
    lines.push("暂无 vitals 数据：还没有页面在采集到之后被隐藏/关闭，或这几天没有访问。");
    return lines.join("\n");
  }
  lines.push("");
  lines.push(["指标", "n", "p50", "p95", "max"].join("\t"));
  for (const metric of summarize(rows)) {
    lines.push([metric.label, metric.n, fmt(metric.p50), fmt(metric.p95), fmt(metric.max)].join("\t"));
  }
  // 多环境时把 host 拆开：桌面与手机混在一起算 p95，读不出"手机慢还是电脑慢"。
  if (byHost.size > 1) {
    lines.push("");
    lines.push("按 host：");
    for (const [host, count] of [...byHost.entries()].sort((a, b) => b[1] - a[1])) {
      const lcp = summarize(rows.filter((row) => (row?.details?.host ?? "unknown") === host)).find((metric) => metric.key === "lcp");
      lines.push(`  ${host}\t${count} 条\tLCP p50 ${fmt(lcp?.p50)} / p95 ${fmt(lcp?.p95)}`);
    }
  }
  return lines.join("\n");
}

async function main(argv) {
  const flag = (name) => {
    const index = argv.indexOf(`--${name}`);
    return index === -1 ? undefined : argv[index + 1];
  };
  const daysRaw = Number(flag("days") ?? 1);
  const days = Number.isFinite(daysRaw) && daysRaw >= 1 ? Math.floor(daysRaw) : 1;
  const home = process.env.LIFEOS_HOME ?? join(homedir(), ".lifeos");
  const files = await filesOf(home, days);
  const rows = await vitalsRowsOf(files.map((file) => file.path));
  const byHost = new Map();
  for (const row of rows) {
    const host = row?.details?.host ?? "unknown";
    byHost.set(host, (byHost.get(host) ?? 0) + 1);
  }
  const from = files[0]?.date ?? "—";
  const to = files[files.length - 1]?.date ?? "—";
  console.log(renderReport({ days, from, to, rows, byHost }));
  if (files.length === 0) console.log(`（没有找到 frontend-*.jsonl：${join(home, "logs")}）`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv.slice(2));
}
