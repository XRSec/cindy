// @vitest-environment jsdom
/**
 * Unit tests for the unified GroupTaskBlackboardDrawer component and
 * useGroupTaskOrchestrator hook (no lobby task-switcher or composer hijacking).
 */
import { cleanup, fireEvent, render, renderHook, screen, act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GroupBlackboard } from '@cindy/maker-shared/groupTaskOrchestration';
import { GroupTaskBlackboardDrawer } from '../group-tasks/GroupTaskBlackboardDrawer';
import { useGroupTaskOrchestrator } from '../group-tasks/useGroupTaskOrchestrator';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => 1,
  isDataOwnerGenerationCurrent: () => true,
}));

function makeBlackboard(overrides: Partial<GroupBlackboard> = {}): GroupBlackboard {
  return {
    version: 2,
    groupId: 'grp-1',
    title: '群共享黑板',
    goal: 'Unify group blackboard and per-bot group memory',
    status: 'in_progress',
    sessionEpoch: 2,
    threadEpochs: {},
    activeStreams: [
      {
        id: 's1',
        title: 'Refactor memory paths',
        status: 'doing',
        assigneeBotId: 'moCode',
        updatedAt: '2026-11-26T12:00:00.000Z',
      },
    ],
    pendingFinalization: {
      moCi: [
        {
          id: 'ci-1',
          requestedByBotId: 'moCode',
          note: 'Run unit tests',
          requestedAt: '2026-11-26T12:01:00.000Z',
        },
      ],
      moDoc: [],
      moGit: [],
    },
    confirmedConstraints: [
      { id: 'c1', text: 'Skip mobile build', confirmedAt: '2026-11-26T10:00:00.000Z' },
    ],
    openQuestionsAndGuesses: [
      { id: 'q1', kind: 'guess', text: '[GUESS] Single blackboard file', createdAt: '2026-11-26T10:00:00.000Z' },
    ],
    todos: [{ id: 't1', text: 'Verify nightly review split', done: false, assigneeBotId: 'moAdmin' }],
    artifacts: [{ path: 'scripts/build-queue.mjs', label: 'build-queue.mjs', kind: 'file' }],
    recentActivity: [
      { at: '2026-11-26T12:02:00.000Z', actorBotId: 'moAdmin', summary: 'Queued MoCI batch' },
    ],
    createdAt: '2026-11-26T10:00:00.000Z',
    updatedAt: '2026-11-26T12:02:00.000Z',
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('GroupTaskBlackboardDrawer', () => {
  it('renders active streams, MoCI pending coalescing queue, todos, and triggers callbacks', () => {
    const onClose = vi.fn();
    const onResetSession = vi.fn();
    const onShareToChat = vi.fn();
    const onUpdateBlackboard = vi.fn();

    render(
      <GroupTaskBlackboardDrawer
        open={true}
        blackboard={makeBlackboard()}
        onClose={onClose}
        onResetSession={onResetSession}
        onShareToChat={onShareToChat}
        onUpdateBlackboard={onUpdateBlackboard}
      />,
    );

    expect(screen.getByText('Epoch #2')).toBeTruthy();
    expect(screen.getByText('Refactor memory paths')).toBeTruthy();
    expect(screen.getByText(/Run unit tests/)).toBeTruthy();

    fireEvent.click(screen.getByLabelText('MoCI clear'));
    expect(onUpdateBlackboard).toHaveBeenCalledWith({
      pendingFinalization: { moCi: [], moDoc: [], moGit: [] },
    });

    fireEvent.click(screen.getByText('Verify nightly review split'));
    expect(onUpdateBlackboard).toHaveBeenCalledWith({
      todos: [{ id: 't1', text: 'Verify nightly review split', done: true, assigneeBotId: 'moAdmin' }],
    });

    fireEvent.click(screen.getByRole('button', { name: 'bots.groupTasks.blackboard.reset' }));
    expect(onResetSession).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'bots.groupTasks.blackboard.share' }));
    expect(onShareToChat).toHaveBeenCalledTimes(1);
  });
});

describe('useGroupTaskOrchestrator', () => {
  it('loads single group blackboard and safely no-ops when preload bridge is absent', async () => {
    const { result: emptyResult } = renderHook(() =>
      useGroupTaskOrchestrator({ groupId: 'grp-1', projectDir: null }),
    );
    expect(emptyResult.current.available).toBe(false);

    const getBlackboard = vi.fn().mockResolvedValue(makeBlackboard());
    const resetSession = vi.fn().mockResolvedValue(makeBlackboard({ sessionEpoch: 3 }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      maker: {
        groupOrchestrator: {
          getBlackboard,
          updateBlackboard: vi.fn(),
          runSlashAction: vi.fn(),
          resetSession,
          onChanged: () => () => undefined,
        },
      },
    };

    const { result } = renderHook(() =>
      useGroupTaskOrchestrator({ groupId: 'grp-1', projectDir: '/tmp/repo' }),
    );
    await act(async () => {});
    expect(result.current.available).toBe(true);
    expect(result.current.hasActiveSignal).toBe(true);
    expect(result.current.blackboard?.sessionEpoch).toBe(2);

    await act(async () => {
      await result.current.resetSession();
    });
    expect(resetSession).toHaveBeenCalledWith({
      groupId: 'grp-1',
      threadRootId: null,
      projectDir: '/tmp/repo',
    });
    expect(result.current.blackboard?.sessionEpoch).toBe(3);
  });
});
