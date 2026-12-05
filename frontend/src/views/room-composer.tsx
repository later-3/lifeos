/**
 * 新建房间模态（Task 0001 · P3-c，拍板 D5）。
 *
 * 用户在 project 上下文里填：标题 + 选成员（多选 Agent）+ 指定 supervisor（默认 = 创建者）。
 * 走 HTTP 端点 `POST /api/agents/:host/projects/:pid/rooms`（host = 当前 Agent = 房间归属，
 * 拍板 D1）；root session 由端点新建。失败把服务端的 code+message 原样显示
 * （成员不存在/归档/项目不可绑定各有可行动文案，backend 2.5）。
 */
import { useState } from "react";
import { Button, Field, controlClass } from "../design/ui";
import { Modal } from "../design/overlay";
import { AgentAvatar } from "./agent-avatar";
import type { Agent } from "../hooks/types";

export function RoomComposer({ projectId, projectName, agentId, agents, onClose, onCreated }: {
  projectId: string;
  projectName: string;
  /** 创建者（host）：房间的归属 Agent，也是 supervisor 的默认值。 */
  agentId: string;
  /** 可选成员 = 全部助手（host 自己固定在内，不出现勾选列表里）。 */
  agents: ReadonlyArray<Agent>;
  onClose: () => void;
  onCreated: (room: { id: string; title: string; root: { agentId: string; sessionId: string } }) => void;
}) {
  const [title, setTitle] = useState("");
  const [picked, setPicked] = useState<ReadonlyArray<string>>([]);
  const [supervisor, setSupervisor] = useState(agentId);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();

  const others = agents.filter((agent) => agent.id !== agentId);
  const canSubmit = title.trim() !== "" && picked.length > 0 && !submitting;

  const toggle = (id: string) => {
    setPicked((previous) => (previous.includes(id) ? previous.filter((item) => item !== id) : [...previous, id]));
    // supervisor 被取消勾选时回落到创建者（它始终是成员，不会失效）
    setSupervisor((current) => (current === id ? agentId : current));
  };

  const submit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(undefined);
    try {
      const response = await fetch(`/api/agents/${agentId}/projects/${projectId}/rooms`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: title.trim(),
          members: [...picked],
          ...(supervisor !== agentId ? { supervisorAgentId: supervisor } : {}),
        }),
      });
      const body = await response.json().catch(() => undefined) as { room?: { id: string; title: string; root: { agentId: string; sessionId: string } }; error?: { message?: string } } | undefined;
      if (!response.ok || body?.room === undefined) {
        setError(body?.error?.message ?? `创建失败（${response.status}）`);
        return;
      }
      onCreated(body.room);
    } catch {
      setError("创建失败（网络错误）");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal title="新建房间" subtitle={`项目 ${projectName} · 房间挂在你（${agentId}）名下，root 会话自动创建`}
      onClose={onClose} width={520}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>取消</Button>
          <Button variant="primary" onClick={() => void submit()} disabled={!canSubmit}
            data-testid="room-create-submit">
            {submitting ? "创建中…" : "创建房间"}
          </Button>
        </>
      }>
      <div className="space-y-4">
        <Field label="标题">
          <input value={title} onChange={(event) => setTitle(event.currentTarget.value)}
            data-testid="room-create-title"
            className={controlClass} placeholder="例如：0038 房间前端联调" autoFocus />
        </Field>
        <Field label="成员（至少选一个其他助手）">
          <div data-testid="room-create-members" className="max-h-52 space-y-1 overflow-y-auto">
            {others.length === 0 && <p className="text-meta text-nav-muted">没有其他助手可加</p>}
            {others.map((agent) => (
              <label key={agent.id}
                className={`flex cursor-pointer items-center gap-2 rounded-control px-2 py-1.5 text-meta ${
                  picked.includes(agent.id) ? "bg-hover text-ink-900" : "text-ink-700 hover:bg-wash-hover"}`}>
                <input type="checkbox" checked={picked.includes(agent.id)} onChange={() => toggle(agent.id)}
                  data-testid={`room-member-${agent.id}`} className="accent-[var(--color-accent)]" />
                <AgentAvatar id={agent.id} name={agent.name} {...(agent.avatar !== undefined ? { avatar: agent.avatar } : {})} size={18} />
                <span className="min-w-0 truncate">{agent.name}</span>
                <span className="ml-auto shrink-0 text-micro text-ink-500">{agent.id}</span>
              </label>
            ))}
          </div>
        </Field>
        {picked.length > 0 && (
          <Field label="supervisor（默认：你）" hint="不 @ 的消息默认路由给它">
            <select value={supervisor} onChange={(event) => setSupervisor(event.currentTarget.value)}
              data-testid="room-create-supervisor" className={controlClass}>
              <option value={agentId}>{agentId}（你）</option>
              {picked.map((id) => (
                <option key={id} value={id}>{agents.find((agent) => agent.id === id)?.name ?? id}</option>
              ))}
            </select>
          </Field>
        )}
        {error !== undefined && (
          <div role="alert" data-testid="room-create-error"
            className="rounded-control bg-danger-soft px-3 py-2 text-meta text-danger">{error}</div>
        )}
      </div>
    </Modal>
  );
}
