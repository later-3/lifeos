// 访客域的 SQLite 存储（契约 §6）：`$LIFEOS_HOME/state/guest.db`，0600。
//
// 事实（本文件是唯一打开点）：
// - 引擎是 **Node 内置 `node:sqlite`**（v24 可用），不是 better-sqlite3 —— 任务约束"不引入新依赖"。
//   代价是启动时一条 `ExperimentalWarning`（stderr，不影响行为，已在 02-design §取舍 1 写明）。
// - 库文件 0600、`state/` 0700，并按 backend 2.13 以 `wx` 补 `state/AGENTS.md`（运行目录要有说明文件）。
// - 连接按**路径**缓存：测试每个用例换临时 `LIFEOS_HOME`，换路径时关旧连接再开新库，
//   否则第二个用例会读到第一个用例的库（隔离失效，testing 2.1）。
// - 事务：`node:sqlite` 没有 better-sqlite3 的 `.transaction()`，用 `BEGIN IMMEDIATE / COMMIT / ROLLBACK` 包一层。
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { resolveHome } from "../home.ts";
import { log } from "../logging.ts";
import { assertRuntimeAccessAllowed } from "../migrations/scope.ts";

/** `state/` 的说明文件内容（已有则不覆盖：`wx`）。 */
const STATE_NOTE = `# state/（运行数据）

本目录存放程序写入的运行数据，**不进版本控制**、不是协作层。

- \`guest.db\`：访客域（邀请码 / 访客用户 / token / 一次性登录码 / 审计），SQLite，0600。
  由 \`src/guest/db.ts\` 创建与维护；token 与登录码只存 sha256。
  同库还有身份地基（users / user_sessions / grants）与房间（rooms / room_members /
  room_messages / room_cursors，R1·B1；room_turns，R1·B2）；各自模块负责自己的表。
- 其他文件（如 \`session-views.json\`）各自在模块头注写明用途。

什么时候读：排查访客登录/邀请码问题时，用 \`sqlite3 state/guest.db\` 只读取证。
怎么用：**不要手工改**——写入方向不明的修改会让哈希对不上（token/登录码都只存 hash）。
`;

/** 契约 §6 的 DDL（原样保留字段名；只加 `IF NOT EXISTS`，保证重复打开幂等）。 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS guest_invites(
  id TEXT PRIMARY KEY, code TEXT UNIQUE, note TEXT, name TEXT, allowed_json TEXT,
  read_only INTEGER, auto_reply INTEGER, require_approval INTEGER,
  expires_at TEXT, max_uses INTEGER, uses INTEGER DEFAULT 0,
  rotated_at TEXT, revoked_at TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS guest_users(
  id TEXT PRIMARY KEY, invite_id TEXT, username TEXT, username_norm TEXT,
  email TEXT, email_norm TEXT, status TEXT, created_at TEXT,
  last_seen_at TEXT, disabled_at TEXT,
  UNIQUE(invite_id, username_norm), UNIQUE(invite_id, email_norm));
CREATE TABLE IF NOT EXISTS guest_tokens(
  id TEXT PRIMARY KEY, user_id TEXT, token_hash TEXT,
  created_at TEXT, expires_at TEXT, revoked_at TEXT, last_seen_at TEXT);
CREATE TABLE IF NOT EXISTS guest_login_codes(
  id TEXT PRIMARY KEY, user_id TEXT, code_hash TEXT,
  created_at TEXT, expires_at TEXT, used_at TEXT, attempts INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS guest_sessions(
  session_id TEXT PRIMARY KEY, user_id TEXT, invite_id TEXT,
  agent_id TEXT, project_id TEXT, feature_id TEXT, task_id TEXT,
  created_at TEXT, last_active_at TEXT);
CREATE TABLE IF NOT EXISTS guest_replies(
  id TEXT PRIMARY KEY, session_id TEXT, entry_id TEXT, text TEXT,
  state TEXT, created_at TEXT, approved_at TEXT, approved_by TEXT);
CREATE TABLE IF NOT EXISTS guest_audit(
  id TEXT PRIMARY KEY, user_id TEXT, invite_id TEXT, action TEXT,
  agent_id TEXT, project_id TEXT, session_id TEXT, created_at TEXT);
-- 身份地基（D1，2026-12-10）：与访客那套并列，不复用 guest_users。
-- 为什么另开两张表：访客是“某个邀请码下的外部人”，这里装的是“这个 Life OS 的用户”（kind: owner|external）。
-- 两者的唯一性、生命周期、归属全不一样；塞进一张表会让每处查询都要带 where kind = …（下一次漏条件的源头）。
CREATE TABLE IF NOT EXISTS users(
  id TEXT PRIMARY KEY, kind TEXT NOT NULL,          -- owner | external
  username TEXT NOT NULL, email TEXT,
  status TEXT NOT NULL DEFAULT 'active',            -- active | pending | disabled
  created_at TEXT NOT NULL, last_seen_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS users_username ON users(kind, username);
CREATE TABLE IF NOT EXISTS user_sessions(
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL, token_hash TEXT NOT NULL,
  created_at TEXT NOT NULL, last_seen_at TEXT, revoked_at TEXT, client_label TEXT);
CREATE TABLE IF NOT EXISTS grants(
  id TEXT PRIMARY KEY, resource_type TEXT NOT NULL, resource_id TEXT NOT NULL,
  principal_type TEXT NOT NULL, principal_id TEXT NOT NULL,
  role TEXT NOT NULL, expires_at TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS grants_principal ON grants(principal_type, principal_id);
CREATE INDEX IF NOT EXISTS grants_resource ON grants(resource_type, resource_id);
CREATE UNIQUE INDEX IF NOT EXISTS user_sessions_hash ON user_sessions(token_hash);
CREATE INDEX IF NOT EXISTS user_sessions_user ON user_sessions(user_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS guest_tokens_hash ON guest_tokens(token_hash);
CREATE INDEX IF NOT EXISTS guest_users_invite ON guest_users(invite_id);
CREATE INDEX IF NOT EXISTS guest_login_codes_user ON guest_login_codes(user_id, created_at);
CREATE INDEX IF NOT EXISTS guest_audit_created ON guest_audit(created_at);
CREATE INDEX IF NOT EXISTS guest_sessions_user ON guest_sessions(user_id);
-- 房间（R1 · B1，任务书 43 / 设计 42 §1）：人与多个 Agent 的公共日志。
-- seq 是服务端单调整数（38 §9 AG2：时间戳是粗时钟会重复），UNIQUE(room_id, seq) 是
-- 并发分配的防御纵深 —— 正常路径在事务里 MAX+1，撞索引说明分配被并发绕过，重试一次。
CREATE TABLE IF NOT EXISTS rooms(
  id TEXT PRIMARY KEY, title TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  speak_mode TEXT NOT NULL DEFAULT 'open',
  created_at TEXT NOT NULL, archived_at TEXT);
CREATE TABLE IF NOT EXISTS room_members(
  room_id TEXT NOT NULL REFERENCES rooms(id),
  principal_type TEXT NOT NULL,               -- user | agent
  principal_id TEXT NOT NULL,
  role TEXT NOT NULL,                         -- owner | member
  joined_at TEXT NOT NULL,
  PRIMARY KEY(room_id, principal_type, principal_id));
CREATE TABLE IF NOT EXISTS room_messages(
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  seq INTEGER NOT NULL,
  author_type TEXT NOT NULL,                  -- user | agent
  author_id TEXT NOT NULL,
  text TEXT NOT NULL,
  mention_json TEXT,                          -- parseMentions 的解析结果（B1 写，读侧原样返回）
  trigger_seq INTEGER,                        -- 这轮触发基于哪个 seq（B2 用，B1 恒 NULL）
  state TEXT NOT NULL DEFAULT 'logged',       -- 消费状态语义由 B2 定义；B1 只写默认值
  via_json TEXT,                              -- 0039：经 Bearer API 送来的标签 {kind:"api",client?}；NULL = 界面通道（cookie/回环）。
                                              -- 铁律：纯标签，永不参与授权（任何 canSee/成员判定不得读它）。
  created_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS room_messages_seq ON room_messages(room_id, seq);
CREATE TABLE IF NOT EXISTS room_cursors(
  room_id TEXT NOT NULL REFERENCES rooms(id),
  consumer_type TEXT NOT NULL,                -- agent | user
  consumer_id TEXT NOT NULL,
  read_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  PRIMARY KEY(room_id, consumer_type, consumer_id));
-- 房间回合队列（R1·B2，37 §2/§3.2）：一行 = 某房间某 Agent 的一次执行。
-- 串行不靠内存锁：partial UNIQUE index 在 DB 层保证同一 room 最多一条 running（与 seq 的
-- UNIQUE 同一手法：防御纵深落在索引，不在调用方自觉）。合并只在 room_turns 一处
-- （同 Agent 已 queued → trigger_seq 取大），room_messages.state 不参与队列语义。
CREATE TABLE IF NOT EXISTS room_turns(
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  agent_id TEXT NOT NULL,
  trigger_seq INTEGER NOT NULL,               -- 合并后取较大值
  state TEXT NOT NULL DEFAULT 'queued',       -- queued | running | done | error | skipped（0034：移出成员时结算）
  notify_agent_id TEXT,                       -- 跑完要唤醒的触发者（D1：agent 触发才填；NULL = 不通知）
  session_id TEXT,                            -- 该 Agent 在本房间的 agent_session（首跑回填，D3）
  created_at TEXT NOT NULL, updated_at TEXT, finished_at TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS room_turns_running
  ON room_turns(room_id) WHERE state = 'running';
-- 房间会话登记表（R3-P2 · Task 0050，设计 §6.1）：append-only，账号/公屏分类的**唯一判据**。
-- 为什么不靠 room_turns.session_id：它会被 removeMember 清掉（0034），分类事实因此丢失；
-- 公屏与私聊同一个 owner（房主），只能靠 kind 区分。未登记但带 lifeos_room 的会话按 private 处理（§11 P1-2）。
CREATE TABLE IF NOT EXISTS room_sessions(
  room_id TEXT NOT NULL REFERENCES rooms(id),
  session_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,                         -- public | private
  created_by TEXT NOT NULL,                   -- 审计用：user:… / guest:… / agent:…
  target TEXT,                                -- 归属键（0069）：owner:local / user:<id>；公屏与存量行为 NULL
  created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS room_sessions_room ON room_sessions(room_id);
`;

let opened: { path: string; db: DatabaseSync } | undefined;

/** `$LIFEOS_HOME/state/guest.db`（唯一一处拼这个路径）。 */
export function guestDbPath(home: string = resolveHome()): string {
  return join(home, "state", "guest.db");
}

/**
 * 打开（必要时创建）访客库。同一路径只开一次；换路径（测试换家目录）时先关旧的。
 *
 * 失败**不吞**（backend 2.9）：目录建不了、库打不开、chmod 失败都抛给调用方，
 * 由路由层转成 500 并记日志 —— 静默返回一个空库会让"邀请码突然全没了"变成不可解释的事故。
 */
export function openGuestDb(home: string = resolveHome()): DatabaseSync {
  assertRuntimeAccessAllowed("openGuestDb"); // files 迁移段不得打开运行库（Task 0001 · P1）
  const path = guestDbPath(home);
  if (opened !== undefined && opened.path === path) return opened.db;
  closeGuestDb();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // 说明文件（backend 2.13）：已存在不覆盖，所以用 wx 并把 EEXIST 当正常分支。
  try {
    writeFileSync(join(dirname(path), "AGENTS.md"), STATE_NOTE, { encoding: "utf8", mode: 0o600, flag: "wx" });
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code !== "EEXIST") throw error;
  }
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(SCHEMA);
    applyColumnMigrations(db);
  } catch (error) {
    db.close();
    throw error;
  }
  // sqlite 按 umask 建文件（通常 0644）——必须显式收敛到 0600。
  chmodSync(path, 0o600);
  opened = { path, db };
  // 刻意**不在这里写日志**：日志层的 `ensureLogsDir()` 只在 `initLogs()` 或首次写入时补
  // `logs/AGENTS.md`，而存储层在启动早期就可能被打开 —— 先写日志会留下一个没有说明文件的
  // `logs/`（home:check 会报错）。打开库不是值得记的事实，值得记的是业务动作（审计表）。
  return db;
}

/** 关闭当前连接（测试与进程退出用；重复调用是空操作）。 */
export function closeGuestDb(): void {
  if (opened === undefined) return;
  try {
    opened.db.close();
  } catch (error) {
    // 关闭失败只可能是已经关了；记一笔但不抛出（退出路径不应该再抛）。
    void log.warn("guest", "closeGuestDb", "关闭访客库失败", {
      details: { message: error instanceof Error ? error.message : String(error) },
    });
  }
  opened = undefined;
}

/**
 * 事务包装：`BEGIN IMMEDIATE` 先拿写锁，避免"两个注册同时读到 uses 再用掉同一个名额"。
 * 回调抛错 → `ROLLBACK` 并把原错误抛出去（backend 2.9）。
 */
export function tx<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = run();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch (rollbackError) {
      void log.error("guest", "tx", "回滚失败", {
        details: { message: rollbackError instanceof Error ? rollbackError.message : String(rollbackError) },
      });
    }
    throw error;
  }
}

/**
 * 加列式迁移（`CREATE TABLE IF NOT EXISTS` 不会给存量库加列）。**幂等**，每次打开都跑。
 *
 * - `guest_invites.role`（D2）：邀请码的角色，缺省 viewer；
 * - `guest_sessions.owner_principal`（D2）：会话归谁，读侧以它为准；
 * - `guest_audit.detail`（B1）：变更摘要（`enabled=true` / `role=runner`），老行留 NULL。
 */
export function applyColumnMigrations(db: DatabaseSync): void {
  ensureColumn(db, "guest_invites", "role", "TEXT DEFAULT 'viewer'");
  ensureColumn(db, "guest_sessions", "owner_principal", "TEXT");
  ensureColumn(db, "guest_audit", "detail", "TEXT");
  // 审计执行者（Task 0006 · S4'）：谁改的（工具路径 = 执行 agentId；owner 路径 = "owner"）。
  // 存量行为 NULL（如实——旧行没有这个维度）。
  ensureColumn(db, "guest_audit", "actor", "TEXT");
  // 房间链接（R2-2 · 0033）：`guest_invites.room_id` 非空 = 房间码（互斥：此时 allowed_json 恒 "[]"）。
  // 刻意**不设** rooms 表的指针列（architect 2026-12-14 拍板）：它与 room_id+revoked_at
  // 描述同一件事，两份状态会在 unrevoke 这类旁路漏同步；「当前有效链接」由 latestRoomInvite()
  // 从 guest_invites 派生（单一事实源）。
  ensureColumn(db, "guest_invites", "room_id", "TEXT");
  // 消息来源标签（0039）：{kind:"api",client?} 或 NULL（界面通道）。铁律：纯标签，永不参与授权 ——
  // 这里只加列，不含任何判定；写入口唯一在 rooms/store.ts 的 appendRoomMessage。
  ensureColumn(db, "room_messages", "via_json", "TEXT");
  // 邀请码组名（T4b/c · 0071）：可选、**不 backfill**（旧行 NULL = 没名字）；`note` 不动。
  ensureColumn(db, "guest_invites", "name", "TEXT");
  // 房间会话的归属键（0069 · 私聊矩阵对称化）：复用判据要能区分"给谁建的"。
  // 存量 private 行为 NULL —— **不参与复用**（无法可靠推断目标，宁多建一条空会话，不串人）。
  ensureColumn(db, "room_sessions", "target", "TEXT");
  // 房间项目（R3-P2 · Task 0050，设计 §12.3）：DM 的 cwd/project 取它；存量由
  // `backfillRoomProjects()`（rooms/store，main.ts 启动时）回填 —— 回填要用 `readAgent`
  //（defaultProjectId 在 agent.json，不在库里），本模块不能 import agents（会成环）。
  ensureColumn(db, "rooms", "project_id", "TEXT");
  // 房间的小组归属（0006c1）：NULL = 普通房间。**不 backfill、无 DEFAULT**：老房 `group_id`
  // 迁移后全 NULL（R7），不给默认值；加列仍走唯一的 `ensureColumn`（幂等）。
  ensureColumn(db, "rooms", "group_id", "TEXT");
  /*
   * 邀请码容器（R3 · Task 0055，设计 0010/07 §3 方案 A）：`rooms_json` 与 `allowed_json` 同形，
   * 一个邀请码可同时携带 Agent 与房间（**不再互斥**）。
   * - 新写只写 `rooms_json`；`room_id` 列保留**只读**（老行兼容 + 回滚用）；
   * - 回填：`room_id` 非空的存量行 → `rooms_json = [{"roomId": room_id}]`；
   * - 幂等：只处理 `rooms_json IS NULL` 的行，第二次跑 0 行（不重复、不报错）。
   */
  ensureColumn(db, "guest_invites", "rooms_json", "TEXT");
  const legacyRooms = db
    .prepare("SELECT id, room_id FROM guest_invites WHERE rooms_json IS NULL AND room_id IS NOT NULL AND room_id <> ''")
    .all() as Array<Record<string, unknown>>;
  const writeRooms = db.prepare("UPDATE guest_invites SET rooms_json = ? WHERE id = ?");
  for (const row of legacyRooms) {
    const inviteId = String(row.id);
    const roomId = String(row.room_id);
    // JS 侧拼 JSON（不依赖 SQLite JSON1）；roomId 是我们自己的 `room-<uuid>` 形状。
    writeRooms.run(JSON.stringify([{ roomId }]), inviteId);
  }
  // 索引在 ensureColumn **之后**建：SCHEMA 的 CREATE INDEX IF NOT EXISTS 对存量库会因列缺失而失败
  // （CREATE TABLE IF NOT EXISTS 对已存在的表什么都不做，列只能靠上面的 ALTER 补）。
  db.exec("CREATE INDEX IF NOT EXISTS idx_guest_invites_room ON guest_invites(room_id)");
}

/**
 * 幂等加列：只有列真的不存在时才 `ALTER TABLE`。
 *
 * 为什么不写在 SCHEMA 里：`CREATE TABLE IF NOT EXISTS` 对**已存在**的表什么都不做，
 * 存量家目录（已经有 guest.db）永远拿不到新列 —— 那是"只加字段不迁移"的经典坑（backend 2.x）。
 */
function ensureColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all().map((row) => String((row as { name?: unknown }).name ?? ""));
  if (columns.includes(column)) return;
  db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
}

/** 统一时间格式：ISO 8601 带毫秒（与全仓 `new Date().toISOString()` 一致，字符串比较即时间序）。 */
export const nowIso = (): string => new Date().toISOString();

/** SQLite 行 → 字符串（NULL 给 undefined，不用空串冒充缺失）。 */
export function text(row: Record<string, unknown>, key: string): string | undefined {
  const value = row[key];
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return undefined;
  return String(value);
}

/** SQLite 行 → 数字（NULL 给 undefined）。 */
export function num(row: Record<string, unknown>, key: string): number | undefined {
  const value = row[key];
  if (typeof value === "number") return value;
  if (typeof value === "bigint") return Number(value);
  if (value === null || value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
