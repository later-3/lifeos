// 迁移段的护栏（Task 0001 · P1）：`files` 段只许改 git 跟踪的文件，**不得**触碰运行数据。
//
// 为什么需要它（实测根因）：`runIdentityMigration` 里三处 `ensureOwnerUser()` 在没有 `state/`
// 的工作区会 insert 一个**新 owner**（`u-${randomUUID()}`），于是"迁移"把 users/ 改名到一个
// 刚刚捏造出来的 id 上，且不报错。修法不是"记得别再调"，而是让错误路径**当次就炸**：
// 文件段执行期间，三个运行库入口一旦被调用立即抛错。
//
// 唯一写入点是 `withMigrationScope`（`finally` 复位）：CLI 一次进程只跑一段，服务进程从不进入
// files 段；测试与调用方不得直接赋值。
/** 迁移段：`files` 只改 git 跟踪的文件；`runtime` 只写运行数据；`all` 两段连续跑（仅主区）。 */
export type MigrationScope = "files" | "runtime" | "all";

let active: MigrationScope | undefined;

/** 当前生效的迁移段（未在迁移中返回 undefined；测试与排障用）。 */
export function activeMigrationScope(): MigrationScope | undefined {
  return active;
}

/**
 * 运行库访问闸（`ensureOwnerUser` / `openGuestDb` / `storeFor` 的第一行调用）。
 * 只有 files 段拦；runtime / all / 普通运行（undefined）一律放行。
 */
export function assertRuntimeAccessAllowed(operation: string): void {
  if (active !== "files") return;
  throw new Error(
    `files 模式不得访问运行库（${operation}）：files 段只改 git 跟踪的文件；`
    + "运行数据（state/、memory/）必须由主区停服后以 --scope=runtime 处理",
  );
}

/** 在指定迁移段里执行；无条件复位（异常路径也不把护栏留在进程里）。 */
export async function withMigrationScope<T>(scope: MigrationScope, fn: () => Promise<T>): Promise<T> {
  const previous = active;
  active = scope;
  try {
    return await fn();
  } finally {
    active = previous;
  }
}
