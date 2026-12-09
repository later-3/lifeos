/**
 * 名字缓存：Agent / 项目 / 任务 id → 展示名。
 *
 * ## 为什么需要它
 *
 * 访客首页要显示"你能访问：前端开发 · lifeos · 场景一…"，而契约 §7 的 `/api/guest/scopes`
 * 只保证给 `{agentId, projectId, featureId?, taskId?}`（`label` 是可选字段）。
 * 主人侧的设置页本来就会拉到 agent/project/任务的名字，顺手记下来：
 * 同一个浏览器里访客页就能说人话；后端给了 `label` 时以它为准。
 *
 * ## 边界
 *
 * - 只存**名字**，不存任何会话内容或凭据；
 * - 读不到就回退成 id（绝不猜、绝不留空）；
 * - mock 与真实实现共用这一份（mock 的离线兜底名在 `guest-mock.ts` 里合并进来）。
 */
const KEY = "lifeos.guest.names.v1";

export function readGuestNames(): Record<string, string> {
  try {
    const raw = localStorage.getItem(KEY);
    return raw === null ? {} : (JSON.parse(raw) as Record<string, string>);
  } catch { return {}; }
}

export function rememberGuestNames(map: Record<string, string>): void {
  try {
    const current = readGuestNames();
    let changed = false;
    for (const [id, name] of Object.entries(map)) {
      if (typeof name !== "string" || name === "" || current[id] === name) continue;
      current[id] = name;
      changed = true;
    }
    if (changed) localStorage.setItem(KEY, JSON.stringify(current));
  } catch { /* 隐私模式：回退成 id */ }
}

/** 一个 id 的展示名；没有就返回 id 本身。 */
export function guestNameOf(id: string): string {
  return readGuestNames()[id] ?? id;
}
