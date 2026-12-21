#!/usr/bin/env python3
# 0088 修：写白名单的"主体可写根"统一由一个派生函数给（判据唯一），并修 owner 主体丢 agents/<id> 的回归
from pathlib import Path

p = Path("src/sandbox/profile.ts")
s = p.read_text()

old = '''  /*
   * 写白名单按**沙箱主体**给（Task 0086 P1-b）：`input.agentId` 是**会话属主**，而主体可能不同
   * （`lifeos_schedule_other` 之后可以造出"创建者 ≠ 会话属主"）。用会话属主算 → 创建者身份
   * + 受害者 agents 目录的写权限 = 提权。
   * 实测（architect）：subject=architect + agentId=coder 时旧代码只 allow `agents/coder`。
   */
  if (input.subject.kind === "agent" && input.subject.agentId !== "") {
    paths.push(canonical(resolve(input.lifeosHome, "agents", input.subject.agentId)));
    // Task 0084：外部工具状态目录（ext-state 规则的写侧落点）——"不 deny"不够，写允许集要显式包含。
    paths.push(canonical(resolve(input.lifeosHome, "state", "ext")));
  }'''
new = '''  // 规则派生的可写根（唯一派生点，见 `ruleWriteRootsOf`）——不要再在这里手写第二条清单。
  paths.push(...ruleWriteRootsOf(input));'''
assert old in s, "writeAllowPaths agent block anchor"
s = s.replace(old, new, 1)

# 派生函数：放在 writeAllowPaths 之前
anchor = '''/**
 * 写允许集（架构师拍板）：cwd + 自己的层 + TMPDIR + /dev/null；guest 只有 cwd + TMPDIR。'''
helper = '''/**
 * **规则派生的可写根**（Task 0088，判据唯一）：
 *
 * | 主体 | 可写根 | 依据 |
 * |---|---|---|
 * | `agent` | `agents/<主体 agentId>` | 自己的层（协议 §5.1） |
 * | `owner` | `agents/<会话属主 agentId>` | 用户是该会话 Agent 的属主；用户在**自己发起的轮次**里要能写它的工作区 |
 * | agent/owner | `state/ext` | `PATH_RULES` 的 `ext-state`（owner/agent `rw`，Task 0084） |
 * | guest/none | 无 | 两者对这些路径都是 `none` |
 *
 * 为什么 owner 要用**会话属主**而不是"随便哪个 agent"：owner 主体只出现在用户自己发起的轮次，
 * 那一轮的会话属于某个 Agent，写它的工作区是合法能力（历史行为）。
 * 为什么 agent 主体只能用**自己**：`lifeos_schedule_other` 之后可以造出"创建者 ≠ 会话属主"，
 * 用会话属主算 = 创建者拿到受害者目录的写权限（Task 0086 P1-b 的洞）。
 *
 * 回归（Task 0088 实证）：这条曾经只在 `subject.kind === "agent"` 分支里 push，
 * 于是 **owner 主体的写白名单里没有 `agents/<会话属主>`** → 用户直接对话的 Agent 写不了自己的工作区（全 EPERM）。
 */
export function ruleWriteRootsOf(input: SandboxProfileInput): string[] {
  const roots: string[] = [];
  const sessionAgent = (input.agentId ?? "").trim();
  const subjectAgent = input.subject.kind === "agent" ? input.subject.agentId.trim() : "";
  if (subjectAgent !== "") roots.push(resolve(input.lifeosHome, "agents", subjectAgent));
  if (input.subject.kind === "owner" && sessionAgent !== "" && sessionAgent !== subjectAgent) {
    roots.push(resolve(input.lifeosHome, "agents", sessionAgent));
  }
  // 外部工具状态目录（ext-state 对 owner/agent 是 rw；guest/none 是 none → 不给）。
  if (input.subject.kind === "owner" || input.subject.kind === "agent") {
    roots.push(resolve(input.lifeosHome, "state", "ext"));
  }
  return [...new Set(roots.map((root) => canonical(root)))];
}

/**
 * 写允许集（架构师拍板）：cwd + 自己的层 + TMPDIR + /dev/null；guest 只有 cwd + TMPDIR。'''
assert anchor in s, "writeAllowPaths doc anchor"
s = s.replace(anchor, helper, 1)
p.write_text(s)
print("writeAllowPaths derives roots from ruleWriteRootsOf")
