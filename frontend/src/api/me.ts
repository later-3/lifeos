/**
 * `GET /api/me`（D1/D2 的身份 + 能力面）：**界面只按能力渲染**，不再按 `principal.kind` 分支。
 *
 * 期望形状（架构师口径；后端路由落地前按缺省处理，见 `capabilitiesOf`）：
 * ```json
 * { "kind": "user" | "guest" | "anonymous-local",
 *   "user": { "id": "...", "username": "..." } | null,
 *   "capabilities": { "canWrite": true, "canAdmin": true } }
 * ```
 * 2026-12-10 实测：D2 分支与演示实例（43135）**都没有这条路由**（`curl /api/me` 返回 SPA HTML），
 * 所以本模块把"404/非 JSON"当作**未知**返回 `undefined`，调用方保留启动时的保守默认值。
 *
 * 失败语义（与派活一致）：
 * - 401 → 抛 `identity_required`（未登录，入口页照旧处理）；
 * - 403/网络错/坏 JSON → 返回 `undefined` + `error` 文案，调用方显示顶部提示但不崩。
 */
export type Capabilities = { canWrite: boolean; canAdmin: boolean };

export type MeResponse = {
  kind?: string;
  user?: { id?: string; username?: string } | null;
  capabilities?: { canWrite?: unknown; canAdmin?: unknown };
};

export type MeResult =
  | { kind: "ok"; capabilities: Capabilities; body: MeResponse }
  | { kind: "unknown"; capabilities?: undefined }
  | { kind: "unauthenticated"; capabilities?: undefined }
  | { kind: "error"; message: string; capabilities?: undefined };

/** 从响应里取能力位；字段缺失一律按 **false**（保守方向：看不到的就别显示入口）。 */
export function capabilitiesOf(body: MeResponse | undefined): Capabilities | undefined {
  const caps = body?.capabilities;
  if (caps === undefined || caps === null) return undefined;
  return { canWrite: caps.canWrite === true, canAdmin: caps.canAdmin === true };
}

export async function fetchMe(): Promise<MeResult> {
  let response: Response;
  try {
    response = await fetch("/api/me", { credentials: "same-origin", headers: { accept: "application/json" } });
  } catch {
    return { kind: "error", message: "网络错误：读不到权限信息" };
  }
  if (response.status === 401) return { kind: "unauthenticated" };
  const text = await response.text().catch(() => "");
  let body: MeResponse | undefined;
  try { body = text === "" ? undefined : JSON.parse(text) as MeResponse; } catch { body = undefined; }
  // 404 / SPA 回退（HTML）/ 坏 JSON：接口还没上 —— 不是错误弹窗，交给调用方用默认值。
  if (body === undefined || !/json/i.test(response.headers.get("content-type") ?? "")) {
    return response.status === 404 ? { kind: "unknown" } : { kind: "error", message: `权限接口返回异常（HTTP ${response.status}）` };
  }
  if (response.status === 403) return { kind: "error", message: "没有权限读取身份信息（403）" };
  if (!response.ok) return { kind: "error", message: `权限接口失败（HTTP ${response.status}）` };
  const capabilities = capabilitiesOf(body);
  if (capabilities === undefined) return { kind: "unknown" };
  return { kind: "ok", capabilities, body };
}
