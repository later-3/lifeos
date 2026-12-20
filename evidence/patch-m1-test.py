from pathlib import Path

# ① M1 测试：insert 之后失败 → 真目录 + 真 SQLite 断言（替换原空转断言）
t = Path("test/entity-origin.test.mjs")
s = t.read_text()
old = """test("①-活性 insert 失败 → createAgent 报错且**实体目录被回滚**（同生共死）", async () => {
  const home = await freshHome();
  try {
    // 注入失败：SQLite TRIGGER 让 entity_origin 的 INSERT 必然 ABORT（不 mock 模块——真数据库路径）
    const { openGuestDb } = await import("../src/guest/db.ts");
    countByEntity("warmup"); // 先让 ensureTable 建表（触发器引用的表必须已存在）
    openGuestDb().exec("CREATE TRIGGER block_entity_origin BEFORE INSERT ON entity_origin"
      + " BEGIN SELECT RAISE(ABORT, '0002-test-blocked'); END;");
    const result = await createAgent({ name: "Blocked" });
    const failedId = "code" in result && result.code === "create_failed" ? undefined : result.id;
    const dir = join(home, "agents", failedId ?? "unknown");
    const exists = await stat(dir).then(() => true).catch(() => false);
    assert.equal(exists, false, "insert 失败 → 实体目录必须被回滚（同生共死）");
  } finally { await rm(home, { recursive: true, force: true }); }
});"""
new = """test("①-活性 insert 失败 → createAgent 报错且**实体目录被回滚**（同生共死）", async () => {
  const home = await freshHome();
  try {
    // 注入失败：SQLite TRIGGER 让 entity_origin 的 INSERT 必然 ABORT（不 mock 模块——真数据库路径）
    const { openGuestDb } = await import("../src/guest/db.ts");
    countByEntity("warmup"); // 先让 ensureTable 建表（触发器引用的表必须已存在）
    openGuestDb().exec("CREATE TRIGGER block_entity_origin BEFORE INSERT ON entity_origin"
      + " BEGIN SELECT RAISE(ABORT, '0002-test-blocked'); END;");
    const result = await createAgent({ name: "Blocked" });
    assert.ok("code" in result && result.code === "create_failed", `insert 失败要冒泡成 create_failed：${JSON.stringify(result)}`);
    // 真实目录断言：新 id 由 name 派生（全新家目录无重名 → slug 即 id），不猜"unknown"
    const { entityId } = await import("../src/segments.ts");
    const slug = entityId("Blocked", "url").ok ? entityId("Blocked", "url").id : undefined;
    assert.ok(slug !== undefined);
    const dir = join(home, "agents", slug);
    const exists = await stat(dir).then(() => true).catch(() => false);
    assert.equal(exists, false, "insert 失败 → 实体目录必须被回滚（同生共死）");
  } finally { await rm(home, { recursive: true, force: true }); }
});

test("①-M1（0003）insert 之后失败 → **无鬼行**（真 SQLite + 真目录断言）", async () => {
  const home = await freshHome();
  try {
    // 注入"insert 之后失败"：删掉骨架模板 layer-agent.md → ensureAgentLayer 抛（真实缺模板路径，
    // 即 reviewer 实测的 ensureDefaultTask 缺 daily 同族）——此时 insertEntityOrigin **已成功**。
    await rm(join(home, "interaction-harness", "skeleton", "layer-agent.md"), { force: true });
    const result = await createAgent({ name: "Target" });
    assert.ok("code" in result && result.code === "create_failed",
      `insert 之后失败要冒泡成 create_failed：${JSON.stringify(result)}`);
    // 真实目录断言：id 由 name 派生（全新家目录无重名）
    const { entityId } = await import("../src/segments.ts");
    const slug = entityId("Target", "url").id;
    const exists = await stat(join(home, "agents", slug)).then(() => true).catch(() => false);
    assert.equal(exists, false, "目录必须被回滚");
    // 真 SQLite 断言：**无鬼行**——insert 成功过一行，catch 补删必须删掉它
    assert.equal(countByEntity(slug), 0, "E1 鬼行必须被 catch 补删（M1）");
    const { openGuestDb } = await import("../src/guest/db.ts");
    const total = Number(openGuestDb().prepare("SELECT COUNT(*) AS n FROM entity_origin").get()?.n ?? 0);
    assert.equal(total, 0, "整表零行（无任何形式的鬼行）");
  } finally { await rm(home, { recursive: true, force: true }); }
});"""
assert old in s
s = s.replace(old, new, 1)
t.write_text(s)
print("M1 test written")
