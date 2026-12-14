/**
 * 取数前缀（B1 · 单壳骨架）：同一个界面，两种身份走两套端点。
 *
 * 设计见 `0003/25-single-shell-design.md` §2：
 * - owner → `/api/...`（**现状直线透传，不改任何行为**）；
 * - guest → `/api/guest/...`（只有访客端点；guest 走 owner 端点即使能调通也不允许）。
 *
 * **B1 只搭骨架**：App 里既有的取数调用暂时保持原样（B2 再逐个换成 `transportOf(principal).fetchJson`）。
 * 这一层的价值是把"哪个前缀"收敛到一个函数，B2/B3 只需替换调用点，不散落 `if guest`。
 */
import { GUEST_ERROR_COPY, GuestFailure } from "./guest.ts";
import type { Principal } from "../principal";

export type Transport = {
  kind: Principal["kind"];
  /** 拼绝对路径（`path` 以 `/` 开头，如 `/agents`）。 */
  url: (path: string) => string;
  /** JSON 取数（与 guest/owner 两侧同一套错误信封 `{error:{code,message}}`）。 */
  fetchJson: <T>(path: string, init?: RequestInit) => Promise<T>;
};

const PREFIX = { owner: "/api", guest: "/api/guest" } as const;

export function transportOf(principal: Principal): Transport {
  const prefix = PREFIX[principal.kind];
  return {
    kind: principal.kind,
    url: (path) => `${prefix}${path.startsWith("/") ? path : `/${path}`}`,
    fetchJson: async <T,>(path: string, init: RequestInit = {}): Promise<T> => {
      const response = await fetch(`${prefix}${path}`, {
        ...init,
        credentials: "same-origin",
        ...(init.body === undefined ? {} : { headers: { "Content-Type": "application/json", ...(init.headers ?? {}) } }),
      });
      const body = (await response.json().catch(() => undefined)) as unknown;
      if (response.ok) return body as T;
      const envelope = body as { error?: { code?: unknown; message?: unknown } } | undefined;
      const code = typeof envelope?.error?.code === "string" ? envelope.error.code : "request_failed";
      const message = typeof envelope?.error?.message === "string" && envelope.error.message !== ""
        ? envelope.error.message
        : GUEST_ERROR_COPY[code] ?? code;
      throw new GuestFailure(code, message, response.status);
    },
  };
}
