// `/api/fs/*` 的授权（安全洞修复，2026-12-10）：
// 之前"默认根 = 整个 LIFEOS_HOME"，任何过了身份闸的访客都能把 agents/ state/ config/ 列出来。
//
// 现在：主人拿全部根；访客只拿 grants 覆盖的项目目录；非主人碰 LIFEOS_HOME 一律 403。
// 真 HTTP + 真 cookie（C4/C6：夹具照抄真响应）。
import { test, beforeEach, afterEach, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installHome } from "../src/home.ts";
import { startOn } from "./server-harness.mjs";
import { closeGuestDb } from "../src/guest/db.ts";
import { createGrant } from "../src/grants.ts";

const AGENT = "lifeosagent";
const SCOPE = { agentId: AGENT, projectId: "workspace" };

let home;
let server;
let base;
let outside;

async function boot() {
  home = await mkdtemp(join(tmpdir(), "lifeos-fs-"));
  outside = await mkdtemp(join(tmpdir(), "lifeos-fs-outside-"));
  await writeFile(join(outside, "notes.md"), "# 项目笔记\n");
  await installHome(process.cwd(), home);
  ({ server, base } = await startOn(home));
}
const close = async () => {
  if (server === undefined) return;
  const current = server;
  server = undefined;
  await new Promise((resolve) => current.close(resolve));
};
beforeEach(boot);
afterEach(close);
after(() => { closeGuestDb(); });

const api = async (path, init = {}) => {
  const response = await fetch(`${base}${path}`, {
    ...init, headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, headers: response.headers };
};

async function guestCookie() {
  await api(`/api/agents/${AGENT}/external`, { method: "PUT", body: JSON.stringify({ enabled: true }) });
  const invite = (await api("/api/guest/invites", {
    method: "POST", body: JSON.stringify({ allowed: [SCOPE] }),
  })).body;
  const reg = await api("/api/guest/register", {
    method: "POST", body: JSON.stringify({ code: invite.code, username: "甲", email: "a@example.com" }),
  });
  assert.equal(reg.status, 200, JSON.stringify(reg.body));
  return { cookie: (reg.headers.get("set-cookie") ?? "").split(";")[0], user: reg.body.user };
}

test("主人：roots 含家目录，能读家目录内文件（行为不变）", async () => {
  const roots = await api("/api/fs/roots");
  assert.equal(roots.status, 200);
  assert.deepEqual(roots.body.roots, [home], "默认根仍是家目录（主人）");

  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "probe.json"), '{"ok":true}\n');
  const content = await api(`/api/fs/content?path=${encodeURIComponent(join(home, "config", "probe.json"))}`);
  assert.equal(content.status, 200, "主人读家目录内的文件照旧");
  assert.equal(content.body.content.trim(), '{"ok":true}');
  assert.equal((await api(`/api/fs/tree?path=${encodeURIComponent(home)}`)).status, 200);
});

test("访客：roots 为空数组（只有 workspace 授权 → 没有可浏览目录）", async () => {
  const { cookie } = await guestCookie();
  const roots = await api("/api/fs/roots", { headers: { cookie } });
  assert.equal(roots.status, 200);
  assert.deepEqual(roots.body.roots, [], "不能把主人家目录当根给他");
});

test("访客：读/列 LIFEOS_HOME 内的东西一律 403（config / state / agents / sessions）", async () => {
  const { cookie } = await guestCookie();
  await mkdir(join(home, "config"), { recursive: true });
  await writeFile(join(home, "config", "models.json"), '{"providers":{}}\n');
  for (const path of [home, join(home, "config"), join(home, "config", "models.json"), join(home, "agents"), join(home, "state")]) {
    const content = await api(`/api/fs/content?path=${encodeURIComponent(path)}`, { headers: { cookie } });
    assert.equal(content.status, 403, `content ${path} 应 403，实际 ${content.status}`);
    assert.equal(content.body.error.code, "forbidden");
    const tree = await api(`/api/fs/tree?path=${encodeURIComponent(path)}`, { headers: { cookie } });
    assert.equal(tree.status, 403, `tree ${path} 应 403，实际 ${tree.status}`);
  }
});

test("访客：browse 也在 scope 里（不能拿它当「列全盘」的入口）；写 roots → 403", async () => {
  const { cookie } = await guestCookie();
  const browseHome = await api(`/api/fs/browse?path=${encodeURIComponent(home)}`, { headers: { cookie } });
  assert.equal(browseHome.status, 403);
  const browseOutside = await api(`/api/fs/browse?path=${encodeURIComponent(outside)}`, { headers: { cookie } });
  assert.equal(browseOutside.status, 403, "没有授权的外部目录也不许浏览");

  const reg = await api("/api/fs/roots", { method: "POST", body: JSON.stringify({ path: outside }), headers: { cookie } });
  assert.equal(reg.status, 403);
  assert.equal(reg.body.error.code, "forbidden");
  // 主人仍可加根
  const ownerReg = await api("/api/fs/roots", { method: "POST", body: JSON.stringify({ path: outside }) });
  assert.equal(ownerReg.status, 201, JSON.stringify(ownerReg.body));
});

test("访客：被授予某个项目路径后，只能看那个目录（grant(project) → 根）", async () => {
  const { cookie, user } = await guestCookie();
  // 让访客对这个外部目录有一条 project grant（资源 id 用 agent/project 形式）
  createGrant({
    resourceType: "project",
    resourceId: `${AGENT}/outside-project`,
    principalType: "user",
    principalId: user.id,
    role: "viewer",
  });
  // resolveProjectTarget(AGENT, "outside-project") 需要 projects/<pid>/project.json 或全局项目；
  // 这里通过主人的「打开目录」接口把 outside 注册成该 Agent 的项目，再取它分配到的 pid。
  const opened = await api(`/api/agents/${AGENT}/projects`, { method: "POST", body: JSON.stringify({ path: outside }) });
  assert.ok([200, 201].includes(opened.status), JSON.stringify(opened.body));
  const pid = opened.body.project?.id ?? opened.body.id;
  createGrant({
    resourceType: "project",
    resourceId: `${AGENT}/${pid}`,
    principalType: "user",
    principalId: user.id,
    role: "viewer",
  });

  const roots = await api("/api/fs/roots", { headers: { cookie } });
  assert.equal(roots.status, 200);
  assert.ok(roots.body.roots.includes(outside), `roots 应含授权目录，实际 ${JSON.stringify(roots.body.roots)}`);
  assert.equal(roots.body.roots.includes(home), false, "绝不含家目录");

  const content = await api(`/api/fs/content?path=${encodeURIComponent(join(outside, "notes.md"))}`, { headers: { cookie } });
  assert.equal(content.status, 200);
  assert.match(content.body.content, /项目笔记/);

  // 家目录仍然不许（即使它在别的根里也不行 —— 硬判据）
  const homeFile = await api(`/api/fs/content?path=${encodeURIComponent(join(home, "install-receipt.json"))}`, { headers: { cookie } });
  assert.equal(homeFile.status, 403);
});
