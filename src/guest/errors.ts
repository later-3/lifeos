// 访客域的错误族（`{code, message, status}`）：业务模块只返回它，HTTP 层只做一次转译。
//
// 为什么单独成文件：invites / users / tokens / login-codes / scope 六个模块都要返回同一形状，
// 各写一份类型就会漂（api 2.7 的同一个坑）。信封本体仍是 `src/problem.ts` 的 `problem()`，
// 这里只定义"业务错误长什么样"。
export type GuestStatus = 400 | 401 | 403 | 404 | 409 | 429 | 500;

export type GuestError = {
  code: string;
  message: string;
  status: GuestStatus;
};

export const guestError = (code: string, message: string, status: GuestStatus): GuestError => ({ code, message, status });

/** `T | GuestError` 的收窄（不要用 `"code" in value` —— 正常对象也可能有 code 字段）。 */
export function isGuestError(value: unknown): value is GuestError {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { code?: unknown; message?: unknown; status?: unknown };
  return typeof candidate.code === "string" && typeof candidate.message === "string" && typeof candidate.status === "number";
}
