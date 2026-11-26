// 统一的错误信封：`{ error: { code, message } }`（`specs/code/api/api.md` 2.1）。
//
// 为什么单独成模块：`server.ts` 里这份定义原来是私有的，而新模块（`room-routes.ts`）也要用。
// 两种做法：
//   - 各写一份 → 两份信封形状会漂移（api 2.7 那个坑：同一个对象两处拼装）；
//   - 抽出来一份 → 只有这一处定义。
// 这里选后者。`server.ts` 只是把 `<function>` 换成 `import`，所有调用点一行不改。
export type ProblemStatus = 400 | 403 | 404 | 409 | 413 | 422 | 503;

export function problem(code: string, message: string, status: ProblemStatus) {
  return { body: { error: { code, message } }, status } as const;
}
