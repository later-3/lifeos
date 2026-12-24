// 用户档案的剩余底座（A2 · T3/T4/T6 承载归一后）：默认名、名字归一化、旧目录探针。
// 旧的档案读写 / 头像函数已退役（人 = kind:"human" 实体；头像走 src/avatar.ts）。
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MAX_PROFILE_NAME, defaultProfileName, existingUserId, normalizeAgentName, normalizeName } from "../src/profile.ts";

async function tempHome() {
  return mkdtemp(join(tmpdir(), "lifeos-profile-"));
}

test("默认名字取系统身份（用户拍板：先用主系统用户名）", async () => {
  const name = await defaultProfileName();
  assert.ok(typeof name === "string" && name.length > 0);
  assert.notEqual(name.trim(), "");
});

test("名字清洗：压空白、截断、空串不算数", () => {
  assert.equal(normalizeName("  Xu   Later "), "Xu Later");
  assert.equal(normalizeName("   "), undefined);
  assert.equal(normalizeName(123), undefined);
  assert.equal(normalizeName("x".repeat(100)).length, MAX_PROFILE_NAME);
  assert.equal(normalizeAgentName("  a   b ", 60), "a b");
});

test("existingUserId：旧 users/<uid>/user.json 真在才返回（缺失 → undefined）", async () => {
  const home = await tempHome();
  assert.equal(await existingUserId(home), undefined, "没有 users/ → undefined");
  await mkdir(join(home, "users", "xu"), { recursive: true });
  assert.equal(await existingUserId(home), undefined, "有目录但缺 user.json → 不算");
  await writeFile(join(home, "users", "xu", "user.json"), JSON.stringify({ id: "xu" }), "utf8");
  assert.equal(await existingUserId(home), "xu");
});
