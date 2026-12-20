// E1 拥有关系（Task 0001 · P0-B/C；模型见 features/f-7oehg56ofam8/docs/02 §2）。
//
// **E1 的语义只是"来源/拥有"（谁建的）**；授权永远只在 E2（grants）——两者不互相推导
// （03-设计修订 §P0-B：这正是评审 P0-B 的病因，别在这里加任何授权判断）。
//
// 覆盖面（评审关门决策）：**仅 ai 恰一行；human 0 行**——human 的"我是谁"由账号 id 决定
// （identity users.id），不需要"归属"。
//
// 存储：guest.db（与 users/grants 同库——E1/E2 同库一次 join 画出整棵树，02 文档 §1）。
// 本机实体的 instance_id = "local"；远端（联邦）实体的 instance_id = 对方实例，远期才用。
import { nowIso, openGuestDb } from "./guest/db.ts";

export type EntityOriginRow = {
  entityId: string;
  instanceId: string;
  userId: string;
  createdAt: string;
};

const ensureTable = (): void => {
  openGuestDb().prepare(
    "CREATE TABLE IF NOT EXISTS entity_origin ("
    + "entity_id TEXT NOT NULL, instance_id TEXT NOT NULL DEFAULT 'local',"
    + "user_id TEXT NOT NULL, created_at TEXT NOT NULL,"
    + "PRIMARY KEY (instance_id, entity_id))",
  ).run();
};

/** 写一条归属（幂等：同 (instance, entity) 已存在即跳过——迁移与写入口共用，不重复计数）。 */
export function insertEntityOrigin(entityId: string, userId: string, instanceId = "local"): void {
  ensureTable();
  openGuestDb().prepare(
    "INSERT OR IGNORE INTO entity_origin(entity_id, instance_id, user_id, created_at) VALUES(?, ?, ?, ?)",
  ).run(entityId, instanceId, userId, nowIso());
}

/** 某实体的归属行数（"仅 ai 恰一行、human 零行"的计数口径）。 */
export function countByEntity(entityId: string): number {
  ensureTable();
  return Number(
    openGuestDb().prepare("SELECT COUNT(*) AS n FROM entity_origin WHERE entity_id = ?").get(entityId)?.n ?? 0,
  );
}

/** 删除某实体的归属行（Task 0003 · M1：createAgent 的补丁-还原防御——insert 成功后其余步骤失败时，
 *  catch 里补删，不留"没有实体的归属行"鬼行）。返回是否真删了行。 */
export function deleteEntityOrigin(entityId: string, instanceId = "local"): boolean {
  ensureTable();
  return Number(
    openGuestDb().prepare("DELETE FROM entity_origin WHERE entity_id = ? AND instance_id = ?")
      .run(entityId, instanceId).changes,
  ) > 0;
}

/** 某用户拥有的全部实体（本机实例；"哪些 agent 归我"的查询口径）。 */
export function listByUser(userId: string, instanceId = "local"): EntityOriginRow[] {
  ensureTable();
  return (openGuestDb().prepare(
    "SELECT entity_id, instance_id, user_id, created_at FROM entity_origin"
    + " WHERE user_id = ? AND instance_id = ? ORDER BY created_at",
  ).all(userId, instanceId) as Array<Record<string, unknown>>).map((row) => ({
    entityId: String(row.entity_id),
    instanceId: String(row.instance_id),
    userId: String(row.user_id),
    createdAt: String(row.created_at),
  }));
}
