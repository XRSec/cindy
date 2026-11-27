import type { GroupBlackboard } from '../../../shared/groupTaskOrchestration.js';

export function buildGroupBlackboardTurnBlock(input: {
  blackboard: GroupBlackboard | null;
  blackboardFilePath?: string | null;
}): string {
  const { blackboard, blackboardFilePath } = input;
  const pathLine = blackboardFilePath?.trim()
    ? `- 共享黑板文件: \`${blackboardFilePath.trim()}\`（可直接读写该 JSON，或在回复末尾附带 \`<cindy-blackboard-patch>{...}</cindy-blackboard-patch>\` 增量登记；直接编辑 JSON 时请使用标准字段：顶层 \`status\` 为 \`"idle"|"in_progress"|"blocked"|"done"\`、\`updatedAt\`，\`activeStreams[]\` 含 \`{id,title,status:"doing"|"blocked"|"done",assigneeBotId,files}\`，尾置队列写顶层 \`pendingFinalization.{moCi,moDoc,moGit}\`）`
    : '';

  if (!blackboard) {
    if (!pathLine) return '';
    return [
      '## 群共享黑板（Group Shared Blackboard）',
      pathLine,
      '- 多任务尾置合并约定：当群内有多项并行改动时，代码修改阶段避免各自触发全量编译；将待验证项登记到黑板 `pendingFinalization`（`requestMoCi` / `requestMoDoc` / `requestMoGit`），待批次末尾统一由 MoCI 编译、moDoc 更新文档、MoGit 整理提交。',
    ].join('\n');
  }

  const hasContent =
    Boolean(blackboard.goal) ||
    blackboard.activeStreams.length > 0 ||
    blackboard.pendingFinalization.moCi.length > 0 ||
    blackboard.pendingFinalization.moDoc.length > 0 ||
    blackboard.pendingFinalization.moGit.length > 0 ||
    blackboard.confirmedConstraints.length > 0 ||
    blackboard.openQuestionsAndGuesses.some((q) => !q.resolved) ||
    blackboard.todos.length > 0 ||
    blackboard.artifacts.length > 0 ||
    Boolean(blackboard.summary);

  if (!hasContent && !pathLine) return '';

  const lines: string[] = [
    '## 群共享黑板（Group Shared Blackboard）',
    ...(pathLine ? [pathLine] : []),
    `- 状态: \`${blackboard.status}\` · Epoch #${blackboard.sessionEpoch}`,
  ];

  if (blackboard.goal) {
    lines.push(`- 当前目标: ${blackboard.goal}`);
  }

  if (blackboard.activeStreams.length > 0) {
    lines.push('', '### 当前并行事项（activeStreams）');
    for (const s of blackboard.activeStreams) {
      const files = s.files?.length ? ` [files: ${s.files.join(', ')}]` : '';
      lines.push(`- [${s.status}] ${s.title}${s.assigneeBotId ? ` (@${s.assigneeBotId})` : ''}${files}`);
    }
  }

  const { moCi, moDoc, moGit } = blackboard.pendingFinalization;
  if (moCi.length > 0 || moDoc.length > 0 || moGit.length > 0) {
    lines.push('', '### 尾置待合并队列（pendingFinalization — 攒批统一执行）');
    if (moCi.length > 0) {
      lines.push(`- MoCI 待合并编译 (${moCi.length}): ${moCi.map((i) => i.note).join('；')}`);
    }
    if (moDoc.length > 0) {
      lines.push(`- moDoc 待同步文档 (${moDoc.length}): ${moDoc.map((i) => i.note).join('；')}`);
    }
    if (moGit.length > 0) {
      lines.push(`- MoGit 待统一提交 (${moGit.length}): ${moGit.map((i) => i.note).join('；')}`);
    }
  }

  if (blackboard.confirmedConstraints.length > 0) {
    lines.push('', '### 全群已确认约束');
    for (const c of blackboard.confirmedConstraints) {
      lines.push(`- ${c.text}`);
    }
  }

  const unresolved = blackboard.openQuestionsAndGuesses.filter((q) => !q.resolved);
  if (unresolved.length > 0) {
    lines.push('', '### 待确认问题 / 假设');
    for (const item of unresolved) {
      lines.push(`- [${item.kind}] ${item.text}`);
    }
  }

  if (blackboard.todos.length > 0) {
    lines.push('', '### 待办清单');
    for (const todo of blackboard.todos) {
      lines.push(`- [${todo.done ? 'x' : ' '}] ${todo.text}`);
    }
  }

  if (blackboard.artifacts.length > 0) {
    lines.push('', '### 相关产物');
    for (const art of blackboard.artifacts) {
      lines.push(`- ${art.path}${art.label ? ` (${art.label})` : ''}`);
    }
  }

  if (blackboard.summary) {
    lines.push('', '### 摘要', blackboard.summary);
  }

  return lines.join('\n');
}
