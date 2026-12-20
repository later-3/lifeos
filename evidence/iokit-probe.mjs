// 对照实验：宽 iokit-open 是否消除 SEGV（只在内存里测，不提交——结论回执给 architect）
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HEADLESS = "/Users/xulater/Library/Caches/ms-playwright/chromium_headless_shell-1234/chrome-headless-shell-mac-arm64/chrome-headless-shell";
const HOME = "/Users/xulater/.lifeos";

const base = [
  "(version 1)",
  '(deny default (with message "probe"))',
  "(allow process*)", "(allow file-read*)", "(allow sysctl-read)",
  "(allow mach-lookup)", "(allow mach-register)", "(allow mach-priv-task-port (target same-sandbox))",
  "(allow ipc-posix*)", "(allow system-socket)", "(allow signal)",
  `(allow file-write* (subpath ${tmpdir()}))`, `(allow file-write* (subpath ${process.cwd()}))`,
  '(allow network-bind (local ip "*:*"))', '(allow network-inbound (local ip "*:*"))', '(allow network-outbound (remote ip "localhost:*"))',
  '(allow file-write* (literal "/dev/null"))', '(allow file-ioctl (literal "/dev/null"))',
];

const variants = {
  "narrow-iokit(=现在ESSENTIALS)": base.concat([
    "(allow iokit-open",
    '  (iokit-registry-entry-class "IOSurfaceRootUserClient")',
    '  (iokit-registry-entry-class "RootDomainUserClient")',
    '  (iokit-user-client-class "IOSurfaceSendRight")',
    ")",
  ]),
  "broad-iokit(对照)": base.concat(["(allow iokit-open)", "(allow iokit-get-properties)"]),
};

const dir = mkdtempSync(join(tmpdir(), "iokit-probe-"));
for (const [name, lines] of Object.entries(variants)) {
  const sb = join(dir, name.replace(/[^a-z0-9]/gi, "-") + ".sb");
  writeFileSync(sb, lines.join("\n") + "\n");
  const r = spawnSync("/usr/bin/sandbox-exec", ["-f", sb, HEADLESS,
    "--no-sandbox", "--headless", "--disable-gpu", `--user-data-dir=${join(dir, "ud")}`,
    "--dump-dom", "data:text/html,<b>x</b>"], { encoding: "utf8", timeout: 20000 });
  const sig = r.signal ?? "";
  const stdout = (r.stdout ?? "").replace(/\s+/g, " ").slice(0, 60);
  console.log(`${name}: status=${r.status} signal=${sig} out=${stdout}`);
}
