// host-switch 的判定：Caddyfile 里 `lifeos.ai4child.asia` 的 `/api` 上游在哪一行、换成什么、怎么换回来。
//
// 为什么判定单独成模块（backend 2.7）：这里每一处都改**唯一入口**——改错一个字节，手机端整站 502，
// 而脚本在 Mac 上跑、看不到 Caddy 日志。「幂等」「往返逐字节还原」「失败还原」都必须是可穷举的纯函数，
// 不能夹在 ssh / sudo / curl 的编排里。
//
// 判据来自设计 §3.2：两档上游（mac = unix socket，ai = 127.0.0.1:43130），只动主域那一块的
// `@x path /api/*` → `handle @x { reverse_proxy … }`；nas / llm / gui 三个站一个字都不许碰。
export const SITE = "lifeos.ai4child.asia";

/** 两档上游（**唯一一处**定义；改端口只改这里）。ai 的 43130 是 frpc 在 hk 上的落点（e776 分配）。 */
export const TARGETS = {
  mac: { upstream: "unix//run/lifeos/api.sock", label: "Mac（unix socket，经 ssh -R 反隧道到 Mac 43120）" },
  ai: { upstream: "127.0.0.1:43130", label: "pop-os（frpc lifeos-api 43130 → pop-os 127.0.0.1:43120）" },
};

/** 上游值 → 端名。认不出时 `unknown`（调用方必须报出来，不能猜一个当默认）。 */
export function classifyUpstream(upstream) {
  for (const [name, target] of Object.entries(TARGETS)) {
    if (target.upstream === upstream) return name;
  }
  return "unknown";
}

const countChar = (line, ch) => {
  let n = 0;
  for (const c of line) if (c === ch) n += 1;
  return n;
};

/**
 * 站点块的行范围（含首尾）。
 *
 * 括号按**每行的 `{` 与 `}` 计数差**累计，而不是按行缩进猜：本域名的块里就有
 * `try_files {path} /index.html` 这种含大括号的行，逐行净差为 0 才不会被它带偏。
 */
function siteBlockRange(lines, site) {
  const start = lines.findIndex((line) => {
    const m = /^\s*([^\s{#]+)\s*\{/.exec(line);
    return m !== null && m[1] === site;
  });
  if (start === -1) return undefined;
  let depth = 0;
  for (let i = start; i < lines.length; i += 1) {
    depth += countChar(lines[i], "{") - countChar(lines[i], "}");
    if (depth === 0) return { start, end: i };
  }
  return undefined; // 块没闭合：文件本身是坏的
}

/**
 * 定位主域 `/api` 的上游。
 * @returns {{ok: true, upstream: string, line: number, matcher: string, blockStart: number, blockEnd: number}
 *          | {ok: false, reason: string}}
 */
export function locateApiUpstream(text, site = SITE) {
  const lines = String(text).split("\n");
  const block = siteBlockRange(lines, site);
  if (block === undefined) {
    return { ok: false, reason: `找不到 ${site} 站点块（Caddyfile 结构与预期不同，拒绝改动）` };
  }
  let matcher;
  let matcherLine = -1;
  for (let i = block.start; i <= block.end; i += 1) {
    const m = /^\s*@(\w+)\s+path\s+\/api\/\*\s*$/.exec(lines[i]);
    if (m !== null) {
      matcher = m[1];
      matcherLine = i;
      break;
    }
  }
  if (matcher === undefined) {
    return { ok: false, reason: `没找到 ${site} 里 path /api/* 的 matcher（形如「@api path /api/*」），拒绝改动` };
  }
  const handleRe = new RegExp(`^\\s*handle\\s+@${matcher}\\s*\\{`);
  let handleLine = -1;
  for (let i = matcherLine + 1; i <= block.end; i += 1) {
    if (handleRe.test(lines[i])) {
      handleLine = i;
      break;
    }
  }
  if (handleLine === -1) {
    return { ok: false, reason: `没找到 handle @${matcher} { 块（matcher 有、handle 没有），拒绝改动` };
  }
  let depth = 0;
  for (let i = handleLine; i <= block.end; i += 1) {
    depth += countChar(lines[i], "{") - countChar(lines[i], "}");
    if (i > handleLine) {
      const m = /^(\s*)reverse_proxy\s+(\S+)/.exec(lines[i]);
      if (m !== null) {
        return {
          ok: true, upstream: m[2], line: i, matcher,
          blockStart: block.start, blockEnd: block.end,
        };
      }
      if (depth === 0) break;
    }
  }
  return { ok: false, reason: `没找到 handle @${matcher} 块里的 reverse_proxy 行，拒绝改动` };
}

/** 只读：解析当前上游；解析不出来返回 undefined（`--show` 会把它当"结构不认识"报出来）。 */
export function parseUpstream(text, site = SITE) {
  const found = locateApiUpstream(text, site);
  if (found.ok !== true) return undefined;
  return {
    upstream: found.upstream, line: found.line, matcher: found.matcher,
    blockStart: found.blockStart, blockEnd: found.blockEnd,
  };
}

/**
 * 把 `/api` 上游换成 `upstream`，**只改那一行的一个 token**（缩进、行数、别的站全部原样）。
 * 找不到就抛（抛错误比"没改成功却说明成功"安全）。
 */
export function replaceUpstream(text, site = SITE, upstream) {
  const found = locateApiUpstream(text, site);
  if (found.ok !== true) throw new Error(found.reason);
  const lines = String(text).split("\n");
  // 只换 `reverse_proxy` 后面的那一个 token（若这一行还带 `{ … }` 内联块，也原样保留）
  lines[found.line] = lines[found.line].replace(/(\breverse_proxy\s+)(\S+)/, (_all, head) => head + upstream);
  const next = lines.join("\n");
  return { text: next, before: found.upstream, after: upstream, changed: next !== text };
}

/**
 * 上游值 → 「入口这一跳怎么打」（Caddy 就在这条链路的起点）。
 *
 * 为什么需要它（2026-12-18 · 43130 就绪后发现的判据缺口）：目标端"本体可达"与"入口链路可达"是**两件事**——
 * ai 档的本体在 pop-os（ssh 直连 43120），而手机走的是 hk 本机 127.0.0.1:43130（frpc 隧道）。
 * frpc 掉了本体照样活着，只验本体就会"预检通过、切过去 502"。
 */
export function ingressTargetOf(upstream) {
  const unix = /^unix\/(\/.*)$/.exec(String(upstream));
  if (unix !== null) return { kind: "unix", socket: unix[1] };
  const http = /^([A-Za-z0-9_.-]+):(\d+)$/.exec(String(upstream));
  if (http !== null) return { kind: "http", base: `http://${http[1]}:${http[2]}` };
  return { kind: "unknown" };
}

/**
 * 「先同步，再切换」的判定（多端规范 multi-host.md §3，2026-12-18 用户拍板）。
 *
 * 吃一份同步的只读报告（host-sync 的三档统计），回答切不切得：
 * - 普通文件有变化 → **拒**（切换会把半新不旧的数据变成服务两端的现实）；
 * - 只有运行态 / SQLite 组在变 → **放行**（那是活着的服务一直在写的，等不出来）；
 * - 报告本身无效 → **拒**（宁可不切，也不能在“不知道同步状态”的情况下切）。
 * `--force` 在调用方处理（它表示“明确知道两端一致”，不在这里免检）。
 */
export function syncGateVerdict(report, { force = false } = {}) {
  if (force === true) return { ok: true, reason: "--force：明确越过同步闸（操作者自担确认责任）" };
  if (report === undefined || report === null || typeof report !== "object") {
    return { ok: false, reason: "没有同步检查报告（host-sync 没跑或输出读不到）：先跑 host-sync --dry-run" };
  }
  const plain = Number(report.plainChanges);
  if (!Number.isFinite(plain)) {
    return { ok: false, reason: "同步报告里读不到 plainChanges：报告格式不对或工具版本过旧，先重跑 host-sync --dry-run" };
  }
  if (plain > 0) {
    return {
      ok: false,
      reason: `两端有 ${plain} 个普通文件不一致（运行态/SQLite ${Number(report.runtimeChanges ?? 0)}+${Number(report.sqliteChanges ?? 0)} 不拦）：先跑 host-sync --apply，再切；确信一致可 --force`,
    };
  }
  return {
    ok: true,
    reason: `同步闸通过：普通文件 0 变化（运行态 ${Number(report.runtimeChanges ?? 0)} + SQLite ${Number(report.sqliteChanges ?? 0)} 单列，不拦）`,
  };
}

/**
 * 单写者判定（设计 §2.3 v6 + 2026-12-18 architect 拍板：「inactive 端 frozen 就是设计」）。
 *
 * freeze 是**内存态**（重启就丢），所以“谁是写者”不能只靠“切换时冻过”这个记忆，
 * 得能从“现在谁指向上游 + 两端各自 frozen 不 frozen”算出来。切完、重启后、以及任何怀疑时都能问一句。
 *
 * @param {"mac"|"ai"|"unknown"} active Caddyfile 指向的端
 * @param {Record<string, {reachable: boolean, frozen?: boolean}>} ends 两端现状
 * @returns {{state: "single-writer"|"two-writers"|"active-frozen"|"active-down"|"unknown", detail: string}}
 */
export function singleWriterVerdict(active, ends) {
  if (active !== "mac" && active !== "ai") return { state: "unknown", detail: "上游不是两档之一：判不出谁 active" };
  const activeEnd = ends[active];
  if (activeEnd === undefined || activeEnd.reachable !== true) {
    return { state: "active-down", detail: `active=${active} 不可达：它写不了，但新回合也进不来` };
  }
  if (activeEnd.frozen === true) {
    return { state: "active-frozen", detail: `active=${active} 却是冻结态：此刻没有任何一端在服务新回合` };
  }
  const others = Object.keys(ends).filter((name) => name !== active);
  const runningOthers = others.filter((name) => ends[name]?.reachable === true);
  if (runningOthers.length === 0) {
    return { state: "single-writer", detail: `active=${active}（unfrozen）；另一端没在跑，不存在第二个写者` };
  }
  const unfrozen = runningOthers.filter((name) => ends[name].frozen !== true);
  if (unfrozen.length === 0) {
    return { state: "single-writer", detail: `active=${active}（unfrozen）；${runningOthers.join("、")} 已冻结 ✓` };
  }
  return { state: "two-writers", detail: `active=${active} 与 ${unfrozen.join("、")} 都是 unfrozen：此刻不是单写者（切完应只剩 active）` };
}

const pad = (n) => String(n).padStart(2, "0");

/** 备份文件名（本地时刻；Caddyfile.bak.<YYYYMMDD-HHMMSS>，与 Caddyfile 同目录）。 */
export function backupFileName(now = new Date()) {
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`
    + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `Caddyfile.bak.${stamp}`;
}

/**
 * 两端可达性的默认取法（按"脚本在哪台机器上跑"分三条）。
 *
 * 1. **Mac**：mac 端 = 本机 43120；ai 端 = 经 ssh 到 pop-os 打它本机的 43120。
 * 2. **hk 本机**（`/etc/caddy/Caddyfile` 读得到）：mac 端 = 反隧道留下的 unix socket；ai 端 = frpc 在本机开的 43130。
 * 3. **pop-os**（既是 linux 又不是 hk）：两跳都要经过 hk —— mac 走 hk 上的 unix socket、ai 走 hk 上的 43130。
 *    为什么需要这条（2026-12-18 用户要求）：切到 AI 之后手机端还要能"从 AI 切回 Mac"，
 *    而 pop-os 自己既没监听 43130、也没反隧道 socket，它只能"经 hk 看两端"。
 */
export function defaultEnds(platform = process.platform, { caddyLocal = platform !== "darwin" } = {}) {
  if (platform === "darwin") {
    return {
      mac: { kind: "local-http", url: "http://127.0.0.1:43120", label: "Mac 43120（本机）" },
      ai: { kind: "ai-ssh-http", url: "http://127.0.0.1:43120", label: "pop-os 43120（经 ssh）" },
    };
  }
  if (caddyLocal) {
    return {
      mac: { kind: "local-unix", url: "/run/lifeos/api.sock", label: "Mac 43120（经 hk 上的反隧道 socket）" },
      ai: { kind: "local-http", url: "http://127.0.0.1:43130", label: "pop-os 43130（frpc，本机）" },
    };
  }
  return {
    mac: { kind: "caddy-unix", url: "/run/lifeos/api.sock", label: "Mac 43120（经 hk 上的反隧道 socket；本机是 pop-os）" },
    ai: { kind: "caddy-http", url: "http://127.0.0.1:43130", label: "pop-os 43130（frpc；本机是 pop-os，需经 hk）" },
  };
}
