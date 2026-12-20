// 二分：探针 base（无 SEGV）逐块加回真 profile 的 deny，找出引发 SEGV 的那块
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const HEADLESS = "/Users/xulater/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell";
const HOME = "/Users/xulater";
const LHOME = "/Users/xulater/.lifeos";
const CWD = resolve(import.meta.dirname, "..");

const q = (s) => JSON.stringify(s);
const base = [
  "(version 1)",
  '(deny default (with message "probe"))',
  "(allow process*)", "(allow file-read*)", "(allow sysctl-read)",
  "(allow mach-lookup)", "(allow mach-register)", "(allow mach-priv-task-port (target same-sandbox))",
  "(allow ipc-posix*)", "(allow system-socket)", "(allow signal)",
  `(allow file-write* (subpath ${q(tmpdir())}))`, `(allow file-write* (subpath ${q(CWD)}))`,
  '(allow network-bind (local ip "*:*"))', '(allow network-inbound (local ip "*:*"))', '(allow network-outbound (remote ip "localhost:*"))',
  '(allow file-write* (literal "/dev/null"))', '(allow file-ioctl (literal "/dev/null"))',
  "(allow iokit-open",
  '  (iokit-registry-entry-class "IOSurfaceRootUserClient")',
  '  (iokit-registry-entry-class "RootDomainUserClient")',
  '  (iokit-user-client-class "IOSurfaceSendRight")',
  ")",
];

// 模拟真 profile 的规则层：deny osHome 下常见目录（读）
const denyOsHomeRead = [
  `(deny file-read* (subpath ${q(join(HOME, "Library"))}))`,
  `(deny file-read* (subpath ${q(join(HOME, ".ssh"))}))`,
  `(deny file-read* (subpath ${q(LHOME)}))`,
];
// 反制：再把这些路径的读放回来（模拟"后 allow 覆盖前 deny"的 guest 块）
const reallowCwd = [`(allow file-read* (subpath ${q(CWD)}))`];

const variants = {
  "base(无deny，前轮已证无SEGV)": base,
  "base+denyLibrary": base.concat(denyOsHomeRead.slice(0, 1)),
  "base+denyLHOME": base.concat(denyOsHomeRead.slice(2, 3)),
  "base+denyAll(无reallow)": base.concat(denyOsHomeRead),
  "base+denyAll+reallowCwd(guest同构)": base.concat(denyOsHomeRead).concat(reallowCwd),
};

const dir = mkdtempSync(join(tmpdir(), "bisect-"));
for (const [name, lines] of Object.entries(variants)) {
  const sb = join(dir, name.replace(/[^a-z0-9]/gi, "-").slice(0, 40) + ".sb");
  writeFileSync(sb, lines.join("\n") + "\n");
  const r = spawnSync("/usr/bin/sandbox-exec", ["-f", sb, HEADLESS,
    "--no-sandbox", "--headless", "--disable-gpu", `--user-data-dir=${join(dir, "ud-" + Math.random().toString(36).slice(2))}`,
    "--dump-dom", "data:text/html,<b>x</b>"], { encoding: "utf8", timeout: 25000 });
  console.log(`${name}: status=${r.status} signal=${r.signal ?? ""} outLen=${(r.stdout ?? "").length}`);
  const err = (r.stderr ?? "").split("\n").slice(0, 3).join(" | ");
  if (err) console.log(`  stderr: ${err.slice(0, 200)}`);
}
