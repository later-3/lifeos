// 0085 验收脚本：在隔离家目录下跑 agent-reach doctor（经包装层），看状态目录落点与结果
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runExtTool, renderExtResult, extHomeOf } from "../src/ext-tools.ts";

const lifeosHome = await mkdtemp(join(tmpdir(), "lifeos-ext-0085-"));
const spec = { name: "agent-reach", bin: "agent-reach", allowedActions: ["channels", "search", "read", "doctor"] };

const audit = [];
const result = await runExtTool(spec, { action: "doctor", actor: "coder" }, {
  lifeosHome, audit: (entry) => audit.push(entry),
});
console.log("lifeosHome =", lifeosHome);
console.log("state dir  =", extHomeOf(lifeosHome, "agent-reach"));
console.log(renderExtResult(result));
console.log("error =", result.error ?? "(none)");
console.log("audit =", JSON.stringify(audit));
try {
  console.log("state/ext 下目录 =", await readdir(join(lifeosHome, "state", "ext")));
} catch (error) {
  console.log("state/ext 读不到:", String(error).slice(0, 80));
}

const login = await runExtTool(spec, { action: "login" }, { lifeosHome, audit: () => {} });
console.log("login 被拒 =", login.error === "ext_action_not_allowed", "|", login.stderr.slice(0, 80));
