// 进程内**按 key 串行**的锁（唯一实现）。
//
// 为什么抽成模块（Task 0006b）：同一把锁现在有两个消费者——
// ① 建 Task 的编号分配（键 `agent×project×feature`，`src/tasks.ts`）；
// ② 小组分片索引的写入（键 = **被写分片的 agentId**，`src/group-index.ts`）。
// 各写一份锁 = 两套语义（放行时机、Map 清理、失败放行），不会报错只会慢慢漂。
//
// 约束：同一 key 串行；不同 key 并行；**失败也放行**（否则后面永久卡住）。

const locks = new Map<string, Promise<void>>();

/** 在 `key` 的锁里跑一段工作（同一 key 串行）。 */
export async function withKeyedLock<T>(key: string, work: () => Promise<T>): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  /*
   * 下一个等待者等的是「我这段跑完」，不是「结果值」：失败也要放行（否则后面永久卡住）。
   * `next` 必须存下来：收尾时 `locks.get(key) === next` 才删除，避免 Map 长成每个 key 一条常驻项。
   */
  const next = prev.then(() => gate, () => gate);
  locks.set(key, next);
  await prev.catch(() => undefined);
  try {
    return await work();
  } finally {
    release();
    if (locks.get(key) === next) locks.delete(key);
  }
}
