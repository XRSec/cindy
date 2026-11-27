// @vitest-environment jsdom
/**
 * 测试价值：验证 Claude Desktop 风格快速切换器弹窗的快捷键唤起/WebView 转发、空查询分区、Tab 发消息模式、内联筛选药丸与类型标签切换、已归档展开、10 分钟草稿 TTL、全文消息跳转、多端设备隔离与过期结果防护。
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import type { SwitcherDevice } from '@/features/device-link/switcherDevices';
import type { ConversationSearchResponse } from '../../shared/conversationSearch';
import type { QuickSwitcherCatalogPage, QuickSwitcherSession } from '../../shared/quickSwitcher';

const h = vi.hoisted(() => ({
  devices: [] as SwitcherDevice[],
  local: [] as Session[],
  remote: [] as Session[],
  aliases: new Map<string, string>(),
  hidden: new Set<string>(),
  running: new Map<string, { isRunning: boolean }>(),
  catalog: vi.fn(),
  search: vi.fn(),
  get: vi.fn(),
  dirs: vi.fn(),
  invoke: vi.fn(),
  reveal: vi.fn(),
  draft: vi.fn(),
  resetDraft: vi.fn(),
  saveComposerDraft: vi.fn(),
  machine: vi.fn(),
  merge: vi.fn(),
  pin: vi.fn(),
  origin: vi.fn(),
  patched: new Set<(payload: { sessionId: string; patch: Partial<Session> }) => void>(),
  browserCommands: new Set<(payload: { command: string }) => void>(),
  t: (key: string, opts?: Record<string, unknown>) =>
    opts && 'count' in opts
      ? `${key}:${String(opts.count)}`
      : opts && 'project' in opts
        ? `${key}:${String(opts.project)}`
        : key,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: h.t }) }));
vi.mock('@/features/device-link/useMachineSwitcher', () => ({
  useSwitcherDevices: () => h.devices,
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  useRemoteProjectSessions: () => h.remote,
  remoteProjectsStore: {
    getSessionDeviceId: h.origin,
    mergeDeviceSessions: h.merge,
    pinSessionOrigin: h.pin,
  },
}));
vi.mock('@/features/device-link/selectedMachineStore', () => ({
  MACHINE_ALL: 'all',
  MACHINE_LOCAL: 'local',
  setSelectedMachineIdTransient: h.machine,
}));
vi.mock('@/hooks/useCCSessions', () => ({ useCCSessions: () => ({ sessions: h.local }) }));
vi.mock('@/features/cc-agent/hooks/useProjectAliases', () => ({
  useProjectAliases: () => ({ aliases: h.aliases }),
}));
vi.mock('@/features/cc-agent/hooks/useHiddenProjects', () => ({
  useHiddenProjects: () => ({ hiddenProjectKeys: h.hidden }),
}));
vi.mock('@/state/newMakerDraft', () => ({
  patchDraft: h.draft,
  resetDraftWorkspaceTargets: h.resetDraft,
}));
vi.mock('@/lib/composerDraftStore', () => ({
  plainTextToTiptapDoc: (text: string) => ({ type: 'doc', text }),
  saveDraft: h.saveComposerDraft,
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    subscribeAll: () => () => {},
    getRunningSnapshot: () => h.running,
  },
}));

import {
  formatQuickSwitcherSubtitlePath,
  QuickSwitcher,
} from '@/features/cc-agent/QuickSwitcher';
import {
  catalogSessionForGrouping,
  clearQuickSwitcherDraft,
  QUICK_SWITCHER_DRAFT_TTL_MS,
} from '@/features/cc-agent/lib/quickSwitcher';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { clearQuickSwitcherFocus, useQuickSwitcherFocus } from '@/state/quickSwitcherFocus';
import { acquireAppInteractionLock } from '@/lib/appInteractionLock';

function row(id: string, patch: Partial<QuickSwitcherSession> = {}): QuickSwitcherSession {
  return {
    id,
    title: `Task ${id}`,
    workingDir: '/repo',
    workspaceKind: 'project',
    remoteHostId: null,
    agentKind: 'cc',
    status: 'active',
    pinnedAt: null,
    userSendAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    createdAt: '2026-01-01T00:00:00Z',
    _count: { messages: 1 },
    ...patch,
  };
}
const page = (...sessions: QuickSwitcherSession[]): QuickSwitcherCatalogPage => ({
  version: 1,
  sessions,
  nextCursor: null,
});
const emptySearchResponse: ConversationSearchResponse = {
  query: '',
  results: [],
  vectorUsed: false,
  vectorSkipReason: null,
  poolCapped: false,
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function Harness() {
  const location = useLocation();
  const focus = useQuickSwitcherFocus();
  const jumpState = (
    location.state as { searchJump?: { sessionId: string; messageId: string } } | null
  )?.searchJump;
  return (
    <>
      <input aria-label="draft" defaultValue="unsent draft" />
      <output data-testid="route">
        {location.pathname}
        {location.search}
      </output>
      <output data-testid="jump">
        {jumpState ? `${jumpState.sessionId}:${jumpState.messageId}` : ''}
      </output>
      <output data-testid="focus">{focus?.session?.id ?? focus?.project?.projectKey ?? ''}</output>
      <QuickSwitcher revealSidebar={h.reveal} />
    </>
  );
}
function setup(initial = '/settings') {
  render(
    <MemoryRouter initialEntries={[initial]}>
      <Harness />
    </MemoryRouter>,
  );
  screen.getByLabelText('draft').focus();
  fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
  return screen.getByRole('combobox');
}
async function search(query: string) {
  fireEvent.change(screen.getByRole('combobox'), { target: { value: query } });
  await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(0));
}
beforeEach(() => {
  vi.clearAllMocks();
  clearQuickSwitcherDraft();
  h.devices = [];
  h.local = [];
  h.remote = [];
  h.aliases.clear();
  h.hidden.clear();
  h.running.clear();
  h.patched.clear();
  h.browserCommands.clear();
  setDataOwnerGeneration('owner', 1);
  h.catalog.mockResolvedValue(page(row('a'), row('b')));
  h.search.mockResolvedValue(emptySearchResponse);
  h.get.mockImplementation(async (id: string) => catalogSessionForGrouping(row(id)));
  h.dirs.mockResolvedValue([]);
  h.origin.mockReturnValue(undefined);
  h.invoke.mockRejectedValue(new Error('legacy peer'));
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    configurable: true,
    value: vi.fn(),
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'win32',
      onRsbBrowserCommand: (listener: (payload: { command: string }) => void) => {
        h.browserCommands.add(listener);
        return () => h.browserCommands.delete(listener);
      },
      appShortcuts: {
        getState: () => ({ platform: 'win32', overrides: {} }),
        onChanged: () => () => {},
      },
      localDb: {
        conversations: { catalog: h.catalog, search: h.search },
        sessions: { get: h.get },
        recentWorkdirs: { list: h.dirs },
        sessionsPush: {
          onCreated: () => () => {},
          onPatched: (
            listener: (payload: { sessionId: string; patch: Partial<Session> }) => void,
          ) => {
            h.patched.add(listener);
            return () => h.patched.delete(listener);
          },
        },
      },
      deviceLink: { invoke: h.invoke, onRemotePush: () => () => {} },
    },
  });
});
afterEach(() => {
  cleanup();
  clearQuickSwitcherFocus();
  clearQuickSwitcherDraft();
});

describe('quick switch dialog', () => {
  it('opens and focuses from a forwarded WebView shortcut, retains focus on whitespace click, and removes its listener on unmount', async () => {
    const view = render(
      <MemoryRouter>
        <Harness />
      </MemoryRouter>,
    );
    screen.getByLabelText('draft').focus();
    act(() => h.browserCommands.forEach((listener) => listener({ command: 'reload' })));
    expect(screen.queryByRole('dialog')).toBeNull();
    await act(async () =>
      h.browserCommands.forEach((listener) => listener({ command: 'open-quick-switcher' })),
    );
    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole('combobox'));

    (document.activeElement as HTMLElement).blur();
    fireEvent.click(dialog);
    expect(document.activeElement).toBe(screen.getByRole('combobox'));

    act(() =>
      h.browserCommands.forEach((listener) => listener({ command: 'open-quick-switcher' })),
    );
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(screen.getByLabelText('draft')));
    view.unmount();
    expect(h.browserCommands.size).toBe(0);
  });

  it('ignores forwarded shortcuts during recording or an interaction lock', async () => {
    render(
      <MemoryRouter>
        <Harness />
      </MemoryRouter>,
    );
    const forward = () =>
      h.browserCommands.forEach((listener) => listener({ command: 'open-quick-switcher' }));
    document.body.dataset.appShortcutRecording = '1';
    try {
      act(forward);
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally {
      delete document.body.dataset.appShortcutRecording;
    }
    const release = acquireAppInteractionLock();
    try {
      act(forward);
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally {
      release();
    }
    await act(async () => forward());
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('opens the latest keyboard choice when arrow and Enter arrive before the next paint', async () => {
    const input = setup();
    await search('Task');
    act(() => {
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/cc-agent/b'));
  });

  it('does not open a result from the previous query before the new query is painted', async () => {
    const input = setup();
    await search('Task');
    act(() => {
      fireEvent.change(input, { target: { value: 'unmatched' } });
      fireEvent.keyDown(input, { key: 'Enter' });
    });
    expect(h.get).not.toHaveBeenCalled();
    expect(screen.getByTestId('route').textContent).toBe('/settings');
  });

  it('opens from settings with focus, Running/Recent/Actions sections, navigates with arrows, and preserves the background composer draft', async () => {
    h.running.set('b', { isRunning: true });
    const input = setup();
    expect(document.activeElement).toBe(input);
    // 1 running (b) + 2 recent (repo, a) + 3 quick actions = 6 options
    await waitFor(() => expect(screen.getAllByRole('option').length).toBe(6));
    await search('Task');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/cc-agent/b'));
    expect(screen.getByTestId('focus').textContent).toBe('b');
    expect(h.reveal).toHaveBeenCalledOnce();
    expect(h.draft).not.toHaveBeenCalled();
    expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('unsent draft');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('retains draft within 10-minute owner-scoped TTL on Escape/shortcut close, expires after 10 minutes, and clears via × button', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-11-26T10:00:00Z'));
      const input = setup();
      await act(async () => {
        await Promise.resolve();
      });
      fireEvent.change(input, { target: { value: 'Task' } });
      fireEvent.keyDown(input, { key: 'Escape', code: 'Escape' });
      await act(async () => {
        await Promise.resolve();
      });
      expect(screen.queryByRole('dialog')).toBeNull();

      // Reopen within 10 minutes: restores draft for the same owner
      vi.advanceTimersByTime(60_000);
      await act(async () => {
        fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
      });
      expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('Task');

      // Clear × button wipes query + saved draft immediately
      fireEvent.click(screen.getByLabelText('ccAgent.quickSwitcher.clear'));
      expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('');

      // Type again, close, advance past 10-minute TTL -> stale draft cleared on reopen
      fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Stale query' } });
      fireEvent.keyDown(screen.getByRole('combobox'), {
        key: 'k',
        code: 'KeyK',
        ctrlKey: true,
      });
      vi.advanceTimersByTime(QUICK_SWITCHER_DRAFT_TTL_MS + 1_000);
      await act(async () => {
        fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
      });
      expect((screen.getByRole('combobox') as HTMLInputElement).value).toBe('');
    } finally {
      vi.useRealTimers();
    }
  });

  it('toggles Tab Quick-Compose mode, folds newlines when switching back, and pre-fills new chat draft on Enter', async () => {
    const input = setup();
    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(0));

    fireEvent.keyDown(input, { key: 'Tab' });
    const textarea = screen.getByRole('combobox') as HTMLTextAreaElement;
    expect(textarea.tagName).toBe('TEXTAREA');
    expect(textarea.placeholder).toBe('ccAgent.quickSwitcher.placeholderCompose');

    fireEvent.change(textarea, { target: { value: 'Fix login\nregression' } });
    // Tab back to Search folds newlines into spaces
    fireEvent.keyDown(textarea, { key: 'Tab' });
    const searchInput = screen.getByRole('combobox') as HTMLInputElement;
    expect(searchInput.tagName).toBe('INPUT');
    expect(searchInput.value).toBe('Fix login regression');

    // Tab back into Compose and press Enter to prefill NEW_MAKER_DRAFT_KEY and navigate to /cc-agent/new
    fireEvent.keyDown(searchInput, { key: 'Tab' });
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/cc-agent/new'));
    expect(h.saveComposerDraft).toHaveBeenCalledWith(
      '__new_maker_draft__',
      expect.objectContaining({
        focusAtEnd: true,
        text: { type: 'doc', text: 'Fix login regression' },
      }),
    );
  });

  it('supports inline filter pills, Backspace unwinding, ArrowLeft/ArrowRight type tabs, and expandable Archived (N) rows', async () => {
    h.catalog.mockResolvedValue(
      page(
        row('a', { title: 'Task active' }),
        row('arch', { title: 'Task old', status: 'archived' }),
      ),
    );
    const input = setup();
    await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(0));

    // Switch type tabs with ArrowRight when input is empty
    fireEvent.keyDown(input, { key: 'ArrowRight' });
    expect(screen.getAllByRole('tab')[1]!.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(input, { key: 'ArrowLeft' });
    expect(screen.getAllByRole('tab')[0]!.getAttribute('aria-selected')).toBe('true');

    // Collapsed Archived (1) row in active query expands inline on Enter
    await search('Task');
    const optionsBefore = screen.getAllByRole('option');
    expect(optionsBefore.at(-1)!.textContent).toContain('ccAgent.quickSwitcher.archivedCollapse:1');
    fireEvent.click(optionsBefore.at(-1)!);
    await waitFor(() =>
      expect(screen.getAllByRole('option').some((el) => el.textContent?.includes('Task old'))).toBe(
        true,
      ),
    );

    // Inline prefix `project:repo ` creates a removable pill, and Backspace on empty query pops it
    fireEvent.change(input, { target: { value: 'project:repo ' } });
    expect((input as HTMLInputElement).value).toBe('');
    expect(screen.getByText('project:repo')).toBeTruthy();
    fireEvent.keyDown(input, { key: 'Backspace' });
    expect(screen.queryByText('project:repo')).toBeNull();
  });

  it('does not navigate or dismiss while confirming IME input', async () => {
    const input = setup();
    await search('Task');
    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Enter', isComposing: true });
    fireEvent.keyDown(input, { key: 'Escape', isComposing: true });
    expect(h.get).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog')).toBeTruthy();
    fireEvent.compositionEnd(input);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/cc-agent/a'));
  });

  it('keeps the dialog open on scrim click and ignores a late directory result after closing via Escape and reopening', async () => {
    const pending = deferred<QuickSwitcherCatalogPage>();
    h.catalog.mockReturnValueOnce(pending.promise);
    const input = setup();
    await act(async () => {
      await Promise.resolve();
    });
    const overlay = document.querySelector('.modal-scrim');
    expect(overlay).not.toBeNull();
    fireEvent.pointerDown(overlay!, { button: 0, pointerType: 'mouse' });
    fireEvent.pointerUp(overlay!, { button: 0, pointerType: 'mouse' });
    fireEvent.click(overlay!, { button: 0 });
    expect(screen.getByRole('dialog')).toBeTruthy();

    fireEvent.keyDown(input, { key: 'Escape', code: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await act(async () => {
      fireEvent.keyDown(window, { key: 'k', code: 'KeyK', ctrlKey: true });
    });
    await act(async () => pending.resolve(page(row('obsolete', { title: 'Obsolete' }))));
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Obsolete' } });
    expect(screen.queryByRole('option')).toBeNull();
    expect(h.get).not.toHaveBeenCalled();
  });

  it('supplements full-text message search hits with quoted highlighted snippet and navigates with searchJump state', async () => {
    vi.useFakeTimers();
    try {
      const hitItem = {
        session: {
          id: 'b',
          title: 'Task b',
          workingDir: '/repo',
          workspaceKind: 'project' as const,
          agentKind: 'cc' as const,
          status: 'active' as const,
          userSendAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          createdAt: '2026-01-01T00:00:00Z',
          _count: { messages: 2 },
        },
        matchKind: 'content' as const,
        titleMatchIndices: [],
        titleScore: null,
        contentHit: {
          messageId: 'msg-42',
          messageClientId: 'cli-42',
          role: 'assistant' as const,
          createdAt: '2026-01-01T00:00:00Z',
          snippet: null,
          preview: 'context before unique-body-needle after',
          score: 10,
          ftsRank: 1,
          vectorRank: null,
        },
        contentHits: [],
        rankScore: 50,
      };
      h.search.mockResolvedValue({
        query: 'unique-body-needle',
        results: [hitItem],
        vectorUsed: false,
        vectorSkipReason: null,
        poolCapped: false,
      });
      const input = setup();
      await act(async () => {
        await Promise.resolve();
      });
      fireEvent.change(input, { target: { value: 'unique-body-needle' } });
      await act(async () => {
        vi.advanceTimersByTime(130);
      });
      expect(h.search).toHaveBeenCalled();
      expect(screen.getByRole('option').textContent).toContain('“context before unique-body-needle after”');
      await act(async () => {
        fireEvent.keyDown(input, { key: 'Enter' });
      });
      expect(screen.getByTestId('route').textContent).toBe('/cc-agent/b');
      expect(screen.getByTestId('jump').textContent).toBe('b:msg-42');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['/cc-agent/b', '/cc-agent/files/b'])(
    'excludes the active session from organic list on %s while keeping the current task when selecting its project',
    async (route) => {
      setup(route);
      await search('Task');
      expect(screen.getAllByRole('option').map((el) => el.textContent)).toEqual([
        expect.stringContaining('Task a'),
      ]);
      await search('repo');
      fireEvent.click(screen.getByRole('option'));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(h.get).toHaveBeenCalledWith('b');
      expect(screen.getByTestId('route').textContent).toBe('/cc-agent/b');
    },
  );

  it('never redirects a local result through an ambiguous remote task id', async () => {
    h.origin.mockReturnValue('other-device');
    setup();
    await search('Task a');
    fireEvent.click(screen.getByRole('option'));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('ccAgent.quickSwitcher.unavailable'),
    );
    expect(screen.getByTestId('route').textContent).toBe('/settings');
    expect(h.machine).not.toHaveBeenCalled();
  });

  it.each(['close', 'query', 'owner'] as const)(
    'discards a pending selection after %s changes',
    async (change) => {
      const pending = deferred<Session>();
      h.get.mockReturnValue(pending.promise);
      const input = setup();
      await search('Task');
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(h.get).toHaveBeenCalledOnce();
      if (change === 'close') fireEvent.keyDown(input, { key: 'Escape' });
      if (change === 'query') fireEvent.change(input, { target: { value: 'different query' } });
      if (change === 'owner') setDataOwnerGeneration('other', 2);
      await act(async () => pending.resolve(catalogSessionForGrouping(row('a'))));
      expect(screen.getByTestId('route').textContent).toBe('/settings');
      expect(h.machine).not.toHaveBeenCalled();
      expect(h.draft).not.toHaveBeenCalled();
    },
  );

  it('shows local matches while a peer is pending and marks a legacy peer as partial', async () => {
    h.devices = [{ deviceId: 'peer', name: 'Peer', status: 'connected', online: true }];
    const pending = deferred<QuickSwitcherCatalogPage>();
    h.invoke.mockReturnValue(pending.promise);
    setup();
    await search('Task');
    expect(screen.getByRole('status').textContent).toBe('ccAgent.quickSwitcher.incomplete');
    await act(async () => pending.resolve({ version: 0 } as unknown as QuickSwitcherCatalogPage));
    expect(screen.getByRole('status').textContent).toBe('ccAgent.quickSwitcher.incomplete');
    expect(h.invoke).toHaveBeenCalledWith('peer', 'local-db:conversations:catalog', [null]);
  });

  it('preserves the selected identity when a better-ranked remote match arrives', async () => {
    h.catalog.mockResolvedValue(page(row('local', { title: 'Match local' })));
    h.devices = [{ deviceId: 'peer', name: 'Peer', status: 'connected', online: true }];
    const pending = deferred<QuickSwitcherCatalogPage>();
    h.invoke.mockReturnValue(pending.promise);
    const input = setup();
    await search('Match');
    await act(async () => pending.resolve(page(row('remote', { title: 'Match' }))));
    expect(screen.getAllByRole('option')[0]!.getAttribute('aria-selected')).toBe('false');
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/cc-agent/local'));
    expect(h.get).toHaveBeenCalledWith('local');
  });

  it('opens an archived remote task via the collapsed archived row using its explicit origin, without a search jump', async () => {
    const task = row('archived', { title: 'Remote Only', status: 'archived' });
    h.devices = [{ deviceId: 'peer', name: 'Peer', status: 'connected', online: true }];
    h.invoke.mockImplementation(async (_device: string, channel: string) =>
      channel.endsWith(':catalog') ? page(task) : catalogSessionForGrouping(task),
    );
    setup();
    await search('Remote Only');
    // Click collapsed Archived (1) row first to reveal archived items
    fireEvent.click(screen.getByRole('option'));
    await waitFor(() =>
      expect(screen.getByRole('option').textContent).toContain('Remote Only'),
    );
    fireEvent.click(screen.getByRole('option'));
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/cc-agent/archived'));
    expect(h.get).not.toHaveBeenCalled();
    expect(h.invoke).toHaveBeenCalledWith('peer', 'local-db:sessions:get', ['archived']);
    expect(h.pin).toHaveBeenCalledWith('peer', 'archived');
    expect(h.merge).toHaveBeenCalledWith(
      'peer',
      'Peer',
      [expect.objectContaining({ status: 'archived', deviceLinkDeviceId: 'peer' })],
      'archived',
    );
  });

  it('explains a missing target and refuses a project whose task moved', async () => {
    setup();
    await search('Task');
    h.get.mockResolvedValueOnce(null);
    fireEvent.click(screen.getAllByRole('option')[0]!);
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('ccAgent.quickSwitcher.missing'),
    );
    await search('repo');
    h.get.mockResolvedValueOnce(catalogSessionForGrouping(row('a', { workingDir: '/moved' })));
    fireEvent.click(screen.getByRole('option'));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('ccAgent.quickSwitcher.changed'),
    );
    expect(screen.getByTestId('route').textContent).toBe('/settings');
  });

  it('opens an empty project as a draft without creating a task', async () => {
    h.dirs.mockResolvedValue([
      { path: '/empty', exists: true, lastUsedAt: '2026-01-01T00:00:00Z' },
    ]);
    setup();
    await search('empty');
    fireEvent.click(screen.getByRole('option'));
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/cc-agent/new'));
    expect(h.get).not.toHaveBeenCalled();
    expect(h.draft).toHaveBeenCalledWith({
      workingDir: '/empty',
      remoteHostId: null,
      deviceLinkDeviceId: null,
      deviceLinkDeviceName: null,
    });
    expect((screen.getByLabelText('draft') as HTMLInputElement).value).toBe('unsent draft');
  });

  it('clears an injected historical row when a later authoritative delete arrives', async () => {
    setup();
    await search('Task a');
    fireEvent.click(screen.getByRole('option'));
    await waitFor(() => expect(screen.getByTestId('focus').textContent).toBe('a'));
    act(() =>
      h.patched.forEach((listener) => listener({ sessionId: 'a', patch: { status: 'deleted' } })),
    );
    expect(screen.getByTestId('focus').textContent).toBe('');
  });

  it('uses layout horizontal centering without -translate-x-1/2 (preventing -50% vertical jump), fixed palette height, and fixed trailing return-key slot', async () => {
    const input = setup();
    await search('Task');

    const dialog = screen.getByRole('dialog');
    expect(dialog.className).toContain('modal-panel');
    expect(dialog.className).toContain('inset-x-0');
    expect(dialog.className).toContain('mx-auto');
    expect(dialog.className).toContain('h-[min(500px,72vh)]');
    expect(dialog.className).not.toContain('-translate-x-1/2');

    const options = screen.getAllByRole('option');
    expect(options[0]!.getAttribute('aria-selected')).toBe('true');
    expect(options[1]!.getAttribute('aria-selected')).toBe('false');
    const selectedTrailingSlot = options[0]!.querySelector('span[aria-hidden="true"].w-3\\.5');
    const unselectedTrailingSlot = options[1]!.querySelector('span[aria-hidden="true"].w-3\\.5');
    expect(selectedTrailingSlot?.textContent).toBe('↵');
    expect(unselectedTrailingSlot).not.toBeNull();
    expect(unselectedTrailingSlot?.textContent).toBe('');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(selectedTrailingSlot?.textContent).toBe('');
    expect(unselectedTrailingSlot?.textContent).toBe('↵');
  });

  it('shortens home paths to ~ and hides internal Cindy bot storage paths in project subtitles', async () => {
    const botDir = '/Users/xr/Library/Application Support/Cindy/owners/123a8cb/bots/bot_cem';
    expect(formatQuickSwitcherSubtitlePath(botDir)).toBeNull();
    expect(
      formatQuickSwitcherSubtitlePath(
        'C:\\Users\\xr\\AppData\\Roaming\\Cindy\\owners\\123a8cb\\bots\\bot_1795749',
      ),
    ).toBeNull();
    expect(formatQuickSwitcherSubtitlePath('/Users/xr/IDEA.localized/Screen-Remote')).toBe(
      '~/IDEA.localized/Screen-Remote',
    );
    expect(formatQuickSwitcherSubtitlePath('/repo')).toBe('/repo');

    h.catalog.mockResolvedValue(
      page(
        row('bot1', {
          title: 'Chat CEM',
          workingDir: botDir,
        }),
        row('proj1', {
          title: 'Chat Screen',
          workingDir: '/Users/xr/IDEA.localized/Screen-Remote',
        }),
      ),
    );
    setup();
    await search('bot_cem');
    const botOption = screen.getAllByRole('option')[0]!;
    expect(botOption.textContent).toContain('bot_cem');
    expect(botOption.textContent).not.toContain('Application Support');
    expect(botOption.textContent).not.toContain('Cindy/owners');

    await search('Screen-Remote');
    const projectOption = screen
      .getAllByRole('option')
      .find((el) => el.textContent?.includes('~/IDEA.localized/Screen-Remote'));
    expect(projectOption).toBeTruthy();
  });
});
