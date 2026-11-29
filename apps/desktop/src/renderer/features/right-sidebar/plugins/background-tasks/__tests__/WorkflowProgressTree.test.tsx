// @vitest-environment jsdom
/**
 * WorkflowProgressTree UI tests:
 * - Renders sub-agent tool/summary details on a dedicated second line and expands on click.
 * - Hides WorkflowAgentStrip when <= 1 agent and renders it when >= 2 agents.
 */
import { cleanup, fireEvent, render } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (key === 'chat.workflowTree.agentsCount') return `${vars?.count} 个 Agent`;
      if (key === 'chat.workflowTree.state.running') return '运行中';
      if (key === 'chat.workflowTree.state.done') return '已完成';
      if (key === 'usageDashboard.tokensOnly') return `${vars?.tokens} tokens`;
      if (key === 'chat.agentTask.toolUses') return `${vars?.count} 次工具调用`;
      return key;
    },
  }),
}));

import { WorkflowProgressTree } from '../WorkflowProgressTree';
import type { WorkflowTreeModel } from '../workflowProgressModel';

afterEach(() => {
  cleanup();
});

function makeModel(agentCount: number): WorkflowTreeModel {
  const agents = Array.from({ length: agentCount }, (_, i) => ({
    key: `agent-${i}`,
    label: `S0${i}:contract-freeze`,
    state: i === 0 ? 'running' : 'done',
    model: 'auto/gemini-4-hydrogen[1m]',
    lastToolName: 'Bash',
    lastToolSummary: 'git rev-parse --abbrev-ref HEAD && git status --short',
    resultPreview: i === 0 ? undefined : 'Completed cleanly',
  }));
  return {
    aggregate: {
      agentCount,
      status: 'running',
      totalTokens: 139700,
      totalToolCalls: 39,
      durationMs: 107000,
    },
    logs: [],
    groups: [
      {
        title: 'Phase 0: Contract & Stub Freeze (S00)',
        agents,
      },
    ],
  };
}

describe('WorkflowProgressTree', () => {
  // Unit: sub-agent tool details render on a dedicated second line and expand on click.
  // Coverage gap: AgentRow previously squeezed label, model badge, and tool summary on one line with no expand.
  // Minimal failing input: single running sub-agent with long model name and Bash command summary; tier: unit(jsdom).
  it('renders sub-agent tool details on a second line and toggles expansion on click', () => {
    const { container } = render(<WorkflowProgressTree model={makeModel(1)} />);

    expect(container.querySelector('[data-workflow-agent-strip="true"]')).toBeNull();

    const row = container.querySelector('[data-workflow-agent-row="agent-0"]') as HTMLButtonElement | null;
    expect(row).toBeTruthy();
    expect(row?.getAttribute('aria-expanded')).toBe('false');

    const detail = container.querySelector('[data-workflow-agent-detail="agent-0"]');
    expect(detail?.textContent).toBe('Bash · git rev-parse --abbrev-ref HEAD && git status --short');
    expect(detail?.className).toContain('line-clamp-2');

    fireEvent.click(row!);
    expect(row?.getAttribute('aria-expanded')).toBe('true');
    expect(detail?.className).toContain('whitespace-pre-wrap');
  });

  // Unit: WorkflowAgentStrip appears only when >= 2 agents are present in the workflow.
  // Coverage gap: single-agent workflows previously rendered an isolated 8px square above phase headers.
  // Minimal failing input: makeModel(2) vs makeModel(1); tier: unit(jsdom).
  it('renders WorkflowAgentStrip only when there are at least 2 agents', () => {
    const { container } = render(<WorkflowProgressTree model={makeModel(2)} />);
    const strip = container.querySelector('[data-workflow-agent-strip="true"]');
    expect(strip).toBeTruthy();
    expect(strip?.children.length).toBe(2);
  });
});
