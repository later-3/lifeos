// 0088 仪器：回答"我的命令到底跑在哪个 profile 下"
// 判据设计：选一组"内层 profile 与宿主继承 profile 会给出不同答案"的路径。
//  - agents/coder 写：内层（我=coder）允许；若宿主是从 coder 的 bash 起的，外层也允许
//  - state/ext 写：只有 0084/0010 之后的 profile 才有；若被拒 → 说明**内层 profile 没生效**
//  - TMPDIR 写：两层都应允许（基线，确认不是全写面失效）
import { writeFileSync, mkdirSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";

const home = "/Users/xulater/.lifeos";
const probes = [
  ["TMPDIR 基线", `${process.env.TMPDIR}/0088-probe.txt`],
  ["agents/coder（自己）", `${home}/agents/coder/0088-probe.txt`],
  ["agents/architect（别人）", `${home}/agents/architect/0088-probe.txt`],
  ["state/ext（0084 新面）", `${home}/state/ext/0088-probe.txt`],
];
for (const [label, path] of probes) {
  try {
    mkdirSync(path.slice(0, path.lastIndexOf("/")), { recursive: true });
    writeFileSync(path, "x");
    console.log(`ALLOW  ${label}  ${path}`);
    rmSync(path, { force: true });
  } catch (error) {
    console.log(`DENY   ${label}  ${path}  (${error.code ?? error})`);
  }
}

// 我是否已在一个沙箱里（嵌套 apply 一定被拒）
try {
  execFileSync("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/bin/echo", "nested"], { encoding: "utf8" });
  console.log("NESTED: 嵌套 apply 成功 → 当前进程**不在**沙箱里");
} catch (error) {
  console.log("NESTED: 嵌套 apply 被拒 → 当前进程**在**某个沙箱里（不能区分是内层还是继承）");
}
