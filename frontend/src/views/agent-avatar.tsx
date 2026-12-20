/** 头像：图片优先，否则 id 推导色阶 + 首字母（列表与配置面板共用）。 */
import { useState } from "react";
import { avatarBoxStyle } from "../api/avatar-style";
import { AppIcon } from "../design/icons";

export type AgentAvatarSpec = { kind?: string; file?: string; revision?: number };

/**
 * 头像底色（按 id 派生，同一个助手永远同色）。
 *
 * **不能用 `ink-700` / `ink-900`**（2026-11-09 视觉矩阵抓到的缺陷）：
 * 这两个 token 在深色模式下是**近白**（L\*82 / L\*96），而首字母固定用白字
 * → 深色下变成"白底白字"，头像只剩一个空白圆（矩阵图 chat-dark-1280 一眼可见）。
 *
 * 换成语义色后深浅两侧都成立：accent-solid / success / danger / running 都是
 * "深底 + 白字"（它们本身就是为白字设计的，见 theme.ts 的 accentSolid 说明）。
 */
const AVATAR_TONES = ["bg-avatar-1", "bg-avatar-2", "bg-avatar-3"];

export function avatarTone(id: string): string {
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return AVATAR_TONES[Math.abs(hash) % AVATAR_TONES.length]!;
}

export function AgentAvatar({ id, name, avatar, size = 24, className = "" }: {
  id: string; name: string; avatar?: AgentAvatarSpec; size?: number; className?: string;
}) {
  const style = avatarBoxStyle(size);   // 尺寸与首字母字号唯一实现在 avatar-style.ts
  /*
   * 图片加载失败要**回落首字母**（r2-M6）：头像图现在是按 principal 放行的只读资源，
   * 访客在某些情况下拿不到（例如没被授权的 Agent），没有 onError 的话界面上就是一张破图。
   */
  const [failed, setFailed] = useState(false);
  if (!failed && avatar?.kind === "image" && typeof avatar.file === "string") {
    return (
      <img src={`/api/agents/${id}/avatar?v=${avatar.revision ?? 0}`} alt={name} style={style}
        onError={() => setFailed(true)}
        className={`shrink-0 rounded-full object-cover ${className}`} />
    );
  }
  return (
    <span style={style}
      className={`flex shrink-0 items-center justify-center rounded-full font-medium text-white ${avatarTone(id)} ${className}`}>
      {name.slice(0, 1)}
    </span>
  );
}

/**
 * 实体角标（0001 · 用户树）：12px、右下角、**不新开颜色**（底色用 surface + ring-line，与头像同语言）。
 *
 * - `human`：人形 icon（用户实体——owner / 未来访客 human）；
 * - `ai`：**「AI」文字**（与 human 的 icon 天然几何可区分，A4）；
 * - `external`：地球 icon（联邦预留，本轮无数据，纯占位）。
 *
 * 几何契约（A4 断言口径）：角标中心落在头像容器的**右下象限**（x > w/2, y > h/2），
 * 盒非零且面积小于头像盒——「与头像重叠但不被吞没」。
 * 父容器必须 `relative`（调用方负责包一层）；`size < 22` 时降级隐藏（12px 角标压在更小头像上不可读）。
 */
export function AvatarBadge({ kind, size = 22 }: { kind: "human" | "ai" | "external"; size?: number }) {
  if (size < 22) return null;
  return (
    <span data-testid={`avatar-badge-${kind}`}
      className="absolute -bottom-0.5 -right-0.5 flex h-3 w-3 items-center justify-center rounded-full bg-surface font-semibold leading-none text-ink-700 ring-1 ring-line"
      style={{ fontSize: 8 }}>
      {kind === "human"
        ? <AppIcon name="users" size={8} />
        : kind === "external"
          ? <AppIcon name="language" size={8} />
          : "AI"}
    </span>
  );
}
