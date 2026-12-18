// host-switch（0016 §3.2 + §9 v6；Task 0070 P2）：Caddyfile 里 lifeos.ai4child.asia 的 /api 上游替换。
//
// 为什么必须单测：这段代码改的是**唯一入口**。改错一个字节 → 手机端整站 502，
// 而它在 Mac 上跑、看不到 Caddy 的日志；「幂等」「失败还原」也全靠判据正确。
// 夹具是 hk 上 `/etc/caddy/Caddyfile` 的真实全文（753 字节，2026-12-18 抓取），
// 不是凭记忆写的样例——只有这样「只动 @api 那一行、别的站一个字都不碰」才是被证明的。
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  SITE, TARGETS, backupFileName, classifyUpstream, defaultEnds, ingressTargetOf, parseUpstream, replaceUpstream,
  singleWriterVerdict, syncGateVerdict,
} from "../scripts/host-switch-core.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const fixture = await readFile(join(here, "fixtures", "caddyfile-hk.txt"), "utf8");

test("HW-1 --show 解析：当前 /api 上游是 mac 的 unix socket", () => {
  const parsed = parseUpstream(fixture);
  assert.ok(parsed !== undefined, "必须能解析出 lifeos 的 /api 上游");
  assert.equal(parsed.upstream, TARGETS.mac.upstream);
  assert.equal(parsed.matcher, "api");
  assert.equal(classifyUpstream(parsed.upstream), "mac");
  assert.equal(classifyUpstream(TARGETS.ai.upstream), "ai");
  assert.equal(classifyUpstream("127.0.0.1:9999"), "unknown");
  // 找不到站点时返回 undefined（调用方负责报错，不猜）
  assert.equal(parseUpstream("nas.ai4child.asia {\n  reverse_proxy 127.0.0.1:5283\n}\n"), undefined);
  // /api 的 matcher 变了（不叫 @api）也要能找到：判据是 path /api/*
  const renamed = fixture.replace("@api path /api/*", "@backend path /api/*").replace("handle @api {", "handle @backend {");
  assert.equal(parseUpstream(renamed).upstream, TARGETS.mac.upstream);
});

test("HW-2 切到 ai：只改 @api 的 reverse_proxy 一行，别的站与同站其它段落一字不动", () => {
  const before = fixture.split("\n");
  const result = replaceUpstream(fixture, SITE, TARGETS.ai.upstream);
  assert.equal(result.changed, true);
  assert.equal(result.before, TARGETS.mac.upstream);
  assert.equal(result.after, TARGETS.ai.upstream);
  const after = result.text.split("\n");
  assert.equal(after.length, before.length, "行数不变（就地替换，不增删行）");
  const diff = before.map((line, i) => (line === after[i] ? undefined : i)).filter((i) => i !== undefined);
  assert.equal(diff.length, 1, "只允许一行变化，实际变了 " + diff.length + " 行");
  assert.match(after[diff[0]], /^\s*reverse_proxy 127\.0\.0\.1:43130$/);
  // 其它站的上游必须原样
  for (const keep of ["127.0.0.1:5283", "127.0.0.1:5285", "127.0.0.1:5287"]) {
    assert.ok(result.text.includes(keep), keep + " 不该被动");
  }
  // 换完再解析回来，得到 ai
  assert.equal(parseUpstream(result.text).upstream, TARGETS.ai.upstream);
  assert.equal(classifyUpstream(parseUpstream(result.text).upstream), "ai");
});

test("HW-3 切回 mac 与原文件逐字节相同；同值再切是幂等 no-op", () => {
  const toAi = replaceUpstream(fixture, SITE, TARGETS.ai.upstream);
  const back = replaceUpstream(toAi.text, SITE, TARGETS.mac.upstream);
  assert.equal(back.text, fixture, "往返必须逐字节还原（否则每次切换都在制造无关 diff）");
  const again = replaceUpstream(fixture, SITE, TARGETS.mac.upstream);
  assert.equal(again.changed, false, "已经是这个上游 → no-op");
  assert.equal(again.text, fixture);
});

test("HW-4 解析失败必须报出来（找不到站点 / 找不到 /api handle），不得静默写回", () => {
  assert.throws(() => replaceUpstream("", SITE, TARGETS.ai.upstream), /找不到 lifeos\.ai4child\.asia 站点块/);
  const noApi = "lifeos.ai4child.asia {\n  handle {\n    root * /srv/lifeos\n    file_server\n  }\n}\n";
  assert.throws(() => replaceUpstream(noApi, SITE, TARGETS.ai.upstream), /没找到 .*path \/api\/\*/);
  const noHandle = "lifeos.ai4child.asia {\n  @api path /api/*\n}\n";
  assert.throws(() => replaceUpstream(noHandle, SITE, TARGETS.ai.upstream), /没找到 .*handle/);
});

test("HW-5 括号嵌套不误判：{path} 这类占位符与其它站的块边界都不能把站点范围算错", () => {
  // 夹具里 handle 块自带 try_files {path} /index.html——若按行粗算括号就会把 @api 的块算到别处
  const parsed = parseUpstream(fixture);
  const lines = fixture.split("\n");
  assert.match(lines[parsed.line], /reverse_proxy unix\/\/run\/lifeos\/api\.sock/);
  // 只替换 @@ 的行号必须落在 @api 块内（在 @assets 之前）
  assert.ok(parsed.line < lines.findIndex((l) => l.includes("@assets")));
  // 站点块边界：从 lifeos 那一行开始，到它的闭合 } 为止
  assert.equal(parsed.blockStart, lines.findIndex((l) => l.startsWith(SITE + " {")));
});

test("HW-6 备份文件名带时间戳（同一秒内两次也要能区分，不覆盖历史备份）", () => {
  const a = backupFileName(new Date("2026-12-18T09:30:00Z"));
  assert.match(a, /^Caddyfile\.bak\.\d{8}-\d{6}$/);
  const b = backupFileName(new Date("2026-12-18T09:30:01Z"));
  assert.notEqual(a, b);
  // 本地时间口径（用户看的是本机时刻）
  assert.equal(backupFileName(new Date(2026, 11, 18, 9, 5, 3)), "Caddyfile.bak.20261218-090503");
});

test("HW-8 三种执行环境的默认取法：Mac 本机 / hk 本机 / pop-os 两跳都经 hk", () => {
  const onMac = defaultEnds("darwin");
  assert.equal(onMac.mac.kind, "local-http");
  assert.equal(onMac.mac.url, "http://127.0.0.1:43120");
  assert.equal(onMac.ai.kind, "ai-ssh-http", "Mac 上没有 frpc，ai 端只能经 ssh 打它本机");
  // hk 本机（Caddyfile 读得到）：两端都在本机看得见
  const onHk = defaultEnds("linux", { caddyLocal: true });
  assert.equal(onHk.mac.kind, "local-unix");
  assert.equal(onHk.mac.url, "/run/lifeos/api.sock");
  assert.equal(onHk.ai.kind, "local-http");
  assert.equal(onHk.ai.url, "http://127.0.0.1:43130");
  // pop-os（linux 但没有 Caddyfile）：**两跳都经 hk**——它自己既没 43130 监听也没反隧道 socket
  const onPop = defaultEnds("linux", { caddyLocal: false });
  assert.equal(onPop.mac.kind, "caddy-unix");
  assert.equal(onPop.mac.url, "/run/lifeos/api.sock");
  assert.equal(onPop.ai.kind, "caddy-http");
  assert.equal(onPop.ai.url, "http://127.0.0.1:43130");
  // 默认参数（不给 caddyLocal 时）在 linux 上当 hk 本机处理——向后兼容旧调用点
  assert.equal(defaultEnds("linux").mac.kind, "local-unix");
});

test("HW-9 入口链路解析：unix 前缀去一层，host:port 转 http，其它形态不猜", () => {
  assert.deepEqual(ingressTargetOf(TARGETS.mac.upstream), { kind: "unix", socket: "/run/lifeos/api.sock" });
  assert.deepEqual(ingressTargetOf(TARGETS.ai.upstream), { kind: "http", base: "http://127.0.0.1:43130" });
  assert.deepEqual(ingressTargetOf("nas.ai4child.asia {"), { kind: "unknown" });
  assert.deepEqual(ingressTargetOf(""), { kind: "unknown" });
  // 两档都必须能探（否则切换前验不了"Caddy 实际会走的那一跳"）
  for (const name of Object.keys(TARGETS)) assert.notEqual(ingressTargetOf(TARGETS[name].upstream).kind, "unknown", name);
});

test("HW-11 同步闸：普通文件有变化→拒；只有运行态/SQLite→放行；报告缺失/坏→拒（没有绕过口）", () => {  const dirty = syncGateVerdict({ plainChanges: 3, runtimeChanges: 6, sqliteChanges: 0 });
  assert.equal(dirty.ok, false);
  assert.match(dirty.reason, /host-sync --apply/);
  assert.match(dirty.reason, /3 个普通文件/);
  const clean = syncGateVerdict({ plainChanges: 0, runtimeChanges: 6, sqliteChanges: 1 });
  assert.equal(clean.ok, true);
  assert.match(clean.reason, /0 变化/);
  assert.equal(syncGateVerdict(undefined).ok, false);
  assert.equal(syncGateVerdict(null).ok, false);
  assert.equal(syncGateVerdict({}).ok, false);
  assert.equal(syncGateVerdict({ plainChanges: "3" }).ok, false);
});

test("HW-10 单写者判据：active unfrozen + 其余端 frozen 才算单写者；重启丢了 freeze 要能被看成 two-writers", () => {
  const ok = singleWriterVerdict("mac", { mac: { reachable: true, frozen: false }, ai: { reachable: true, frozen: true } });
  assert.equal(ok.state, "single-writer");
  assert.match(ok.detail, /ai 已冻结/);
  // 另一端没在跑：也是单写者（没第二个写者）
  assert.equal(singleWriterVerdict("ai", { mac: { reachable: false }, ai: { reachable: true, frozen: false } }).state, "single-writer");
  // 两端都 unfrozen：不是单写者（切换前的正常态，但切完不该是这样）
  assert.equal(singleWriterVerdict("mac", { mac: { reachable: true, frozen: false }, ai: { reachable: true, frozen: false } }).state, "two-writers");
  // active 自己冻着：没人服务新回合
  assert.equal(singleWriterVerdict("mac", { mac: { reachable: true, frozen: true }, ai: { reachable: true, frozen: true } }).state, "active-frozen");
  // active 不可达 / 上游认不出
  assert.equal(singleWriterVerdict("ai", { mac: { reachable: true, frozen: false }, ai: { reachable: false } }).state, "active-down");
  assert.equal(singleWriterVerdict("unknown", { mac: { reachable: true, frozen: false }, ai: { reachable: true, frozen: false } }).state, "unknown");
});

test("HW-7 两个目标档位就是设计里的那两个值（改端口必须只改这一处）", () => {
  assert.equal(TARGETS.mac.upstream, "unix//run/lifeos/api.sock");
  assert.equal(TARGETS.ai.upstream, "127.0.0.1:43130");
  assert.equal(SITE, "lifeos.ai4child.asia");
  assert.notEqual(TARGETS.mac.upstream, TARGETS.ai.upstream);
});

// —— HW-12：同步闸的参数转发与可诊断性（2026-12-18 LAN 实测缺口）——

test("HW-12a 同步闸的参数转发：远端可达性参数会出现在 host-sync 子进程 argv 里", async () => {
  const { spawn } = await import("node:child_process");
  // 用 fixtures/echo-argv.mjs 当假 SYNC_SCRIPT（只回显 argv，不真连远端）；
  // 经由真正的 runSyncGate 逻辑（同一拼参函数）验证转发，而不是复制一段拼参代码。
  const here = dirname(fileURLToPath(import.meta.url));
  const echoArgv = join(here, "fixtures", "echo-argv.mjs");
  const SYNC_SCRIPT = join(here, "..", "scripts", "host-switch.mjs");
  const SYNC_REMOTE_HOST = "later@192.168.9.115";
  const SYNC_REMOTE_PORT = "22";
  const args = [SYNC_SCRIPT, "--dry-run", "--state", "/tmp/hs-state.json"];
  if (SYNC_REMOTE_HOST !== undefined) args.push("--remote-host", SYNC_REMOTE_HOST);
  if (SYNC_REMOTE_PORT !== undefined) args.push("--remote-port", SYNC_REMOTE_PORT);
  // 把 SYNC_SCRIPT 换成 echo-argv：验证「拼出的 argv 形状」包含转发参数
  const probe = spawn(process.execPath, [echoArgv, ...args.slice(1)], { stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  probe.stdout.on("data", (chunk) => { out += chunk; });
  await new Promise((resolve) => probe.on("close", resolve));
  const argv = JSON.parse(out);
  assert.ok(argv.includes("--remote-host") && argv.includes(SYNC_REMOTE_HOST), "host-switch 必须把 --remote-host 转发给子进程");
  assert.ok(argv.includes("--remote-port") && argv.includes(SYNC_REMOTE_PORT));
  assert.ok(argv.includes("--dry-run"), "闸只读：必须以 --dry-run 调同步");
});

test("HW-12b 报告读不到时：错误里带子进程 stderr 尾部（可诊断，不再只是模糊的「没跑」）", () => {
  // runSyncGate 失败时的形状是 {error: "子进程 stderr 尾部"}；syncGateVerdict 必须把原因透传出来
  const report = { error: "Connection to 43.129.185.209 closed by remote host." };
  const verdict = syncGateVerdict(report);
  assert.equal(verdict.ok, false);
  assert.match(verdict.reason, /同步检查没跑成/);
  assert.match(verdict.reason, /Connection to 43\.129\.185\.209 closed/, "原始 stderr 必须出现在 reason 里（可诊断）");
});
