import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  Archive,
  Bot,
  Folder,
  MessageSquare,
  MessageSquarePlus,
  Plus,
  Search,
  Send,
  Settings,
  Users,
  X,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';

import {
  CHAT_COLOR_TRANSITION_CLASS,
  CHAT_FOCUS_CLASS,
} from '@/components/chat/chatChrome';
import { Badge } from '@/components/ui/badge';
import { Kbd } from '@/components/ui/kbd';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
} from '@/contexts/dataOwnerGeneration';
import { useBotGroupList } from '@/features/bots/botGroupStore';
import { botOpenRoute } from '@/features/bots/botNavigation';
import { useBotProfiles } from '@/features/bots/botStore';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import {
  remoteProjectsStore,
  useRemoteProjectSessions,
} from '@/features/device-link/remoteProjectsStore';
import {
  getRemoteSessionActivity,
  isRemoteSessionActivityActive,
  useRemoteSessionActivityRevision,
} from '@/features/device-link/remoteSessionActivityStore';
import {
  MACHINE_ALL,
  MACHINE_LOCAL,
  setSelectedMachineIdTransient,
} from '@/features/device-link/selectedMachineStore';
import { useSwitcherDevices } from '@/features/device-link/useMachineSwitcher';
import { useAppShortcut } from '@/hooks/useAppShortcut';
import { useCCSessions } from '@/hooks/useCCSessions';
import { isAppInteractionLocked } from '@/lib/appInteractionLock';
import type { Session } from '@/lib/ccAgent.types';
import { plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import {
  resolveConversationSearchOrigins,
  searchDevicesFromSwitcher,
} from '@/lib/conversationSearchFanout';
import { searchConversations } from '@/lib/conversationSearchService';
import { makerChatStore } from '@/lib/makerChatStore';
import { resolveSessionRoute } from '@/lib/orcaSessionIdentity';
import { readQuickSwitcherCatalog } from '@/lib/quickSwitcherService';
import { isDeviceLinkRemotePushCurrent } from '@/lib/remoteDataOwnerPushFence';
import { onPatch, onRefresh } from '@/lib/sessionsBus';
import {
  getLastCreatedTaskWorkspace,
  rememberCreatedTaskWorkspace,
} from '@/state/lastCreatedTaskWorkspace';
import { patchDraft, resetDraftWorkspaceTargets } from '@/state/newMakerDraft';
import {
  clearQuickSwitcherFocus,
  clearQuickSwitcherFocusOutsideRoute,
  patchQuickSwitcherFocusSession,
  requestQuickSwitcherFocus,
} from '@/state/quickSwitcherFocus';
import { extractIpcError } from '@/utils/ipcError';
import type { ConversationSearchResultItem } from '../../../shared/conversationSearch';
import type { QuickSwitcherCatalogPage } from '../../../shared/quickSwitcher';
import { useHiddenProjects } from './hooks/useHiddenProjects';
import { useProjectAliases } from './hooks/useProjectAliases';
import {
  projectIdentityKey,
  projectIdentityKeyForSession,
  projectKeyComparisonKey,
} from './lib/projectGrouping';
import {
  buildEmptyQueryResults,
  catalogSessionForGrouping,
  clearQuickSwitcherDraft,
  consumeQuickSwitcherPrefix,
  projectSwitchTarget,
  QUICK_SWITCHER_TABS,
  quickSwitcherProjects,
  quickSwitcherSessionKey,
  quickSwitcherTimeBucket,
  readQuickSwitcherDraft,
  saveQuickSwitcherDraft,
  searchQuickSwitcher,
  splitHighlightedByIndices,
  splitHighlightedSnippet,
  type HighlightSegment,
  type QuickSwitcherActionDefinition,
  type QuickSwitcherBotGroupItem,
  type QuickSwitcherBotItem,
  type QuickSwitcherComposeTarget,
  type QuickSwitcherFilterPill,
  type QuickSwitcherMode,
  type QuickSwitcherResult,
  type QuickSwitcherSectionId,
  type QuickSwitcherTab,
} from './lib/quickSwitcher';
import { isProjectHidden } from './lib/sidebarProjectVisibility';

const subscribeNever = () => () => {};
const emptyRunningMap = new Map<string, { isRunning?: boolean }>();

function subscribeRunningSessions(listener: () => void): () => void {
  return makerChatStore?.subscribeAll ? makerChatStore.subscribeAll(listener) : subscribeNever();
}

function readRunningSessionsSnapshot(): ReadonlyMap<string, { isRunning?: boolean }> {
  return makerChatStore?.getRunningSnapshot ? makerChatStore.getRunningSnapshot() : emptyRunningMap;
}

const INTERNAL_BOT_WORKDIR_RE = /(?:\/|\\)Cindy(?:\/|\\)owners(?:\/|\\)[^/\\]+(?:\/|\\)bots(?:\/|\\)bot_/i;
const USER_HOME_PREFIX_RE = /^\/(?:Users|home)\/[^/]+(?=\/|$)/;

/**
 * Formats project working directories for display inside Quick Switcher subtitles:
 * - Suppresses internal Cindy Buddy/bot storage directories (`.../Cindy/owners/.../bots/bot_...`)
 * - Collapses `/Users/<name>/...` and `/home/<name>/...` to `~/...`
 */
export function formatQuickSwitcherSubtitlePath(rawPath: string | null | undefined): string | null {
  const trimmed = rawPath?.trim();
  if (!trimmed) return null;
  if (INTERNAL_BOT_WORKDIR_RE.test(trimmed)) return null;
  return trimmed.replace(USER_HOME_PREFIX_RE, '~');
}

function HighlightedText({
  segments,
  baseClassName,
  matchClassName,
}: {
  segments: readonly HighlightSegment[];
  baseClassName: string;
  matchClassName: string;
}) {
  return (
    <>
      {segments.map((segment, index) => (
        <span key={index} className={segment.match ? matchClassName : baseClassName}>
          {segment.text}
        </span>
      ))}
    </>
  );
}

/** Main-window entry; its directory and query state are independent of sidebar search. */
export function QuickSwitcher({ revealSidebar }: { revealSidebar: () => void }) {
  const [open, setOpen] = useState(false);
  const location = useLocation();
  useLayoutEffect(() => {
    clearQuickSwitcherFocusOutsideRoute(location.pathname);
  }, [location.pathname]);
  useEffect(() => () => clearQuickSwitcherFocus(), []);
  useEffect(
    () =>
      window.electronAPI.onRsbBrowserCommand?.(({ command }) => {
        if (
          command === 'open-quick-switcher' &&
          document.body.dataset.appShortcutRecording !== '1' &&
          !isAppInteractionLocked()
        ) {
          // Guest keys cannot reach useAppShortcut; repeated signals must not close the dialog.
          setOpen(true);
        }
      }),
    [],
  );
  useEffect(() => {
    const offLocal = window.electronAPI.localDb.sessionsPush?.onPatched(
      ({ sessionId, patch }, stamp) => {
        if (isDataOwnerPushCurrent(stamp))
          patchQuickSwitcherFocusSession(undefined, sessionId, patch);
      },
    );
    const offPatch = onPatch((id, patch) => patchQuickSwitcherFocusSession(undefined, id, patch));
    const offRemote = window.electronAPI.deviceLink?.onRemotePush?.((push, stamp) => {
      if (
        !isDeviceLinkRemotePushCurrent(push, stamp) ||
        push.channel !== 'local-db:sessions:patched' ||
        !push.payload ||
        typeof push.payload !== 'object'
      )
        return;
      if (
        'sessionId' in push.payload &&
        typeof push.payload.sessionId === 'string' &&
        'patch' in push.payload &&
        push.payload.patch &&
        typeof push.payload.patch === 'object'
      ) {
        patchQuickSwitcherFocusSession(push.deviceId, push.payload.sessionId, push.payload.patch);
      }
    });
    return () => {
      offLocal?.();
      offRemote?.();
      offPatch();
    };
  }, []);
  useAppShortcut(
    'open-quick-switcher',
    () => {
      setOpen((value) => !value);
      return true;
    },
    { stopImmediate: true },
  );
  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      {open && <QuickSwitcherBody close={() => setOpen(false)} revealSidebar={revealSidebar} />}
    </Dialog.Root>
  );
}

function QuickSwitcherBody({
  close,
  revealSidebar,
}: {
  close: () => void;
  revealSidebar: () => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const inputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);
  const priorFocusRef = useRef<WeakRef<HTMLElement> | null>(
    document.activeElement instanceof HTMLElement && typeof WeakRef !== 'undefined'
      ? new WeakRef(document.activeElement)
      : null,
  );
  const selectedOnClose = useRef(false);
  const composing = useRef(false);
  const generation = useRef(0);
  const selectionGeneration = useRef(0);
  const contentSearchGeneration = useRef(0);
  const alive = useRef(true);
  const byPointerRef = useRef(false);
  const lastPointerPosRef = useRef<{ x: number; y: number } | null>(null);

  const [owner] = useState(getDataOwnerGeneration);
  const ownerId = owner.dataOwnerId;
  const [initialDraft] = useState(() => readQuickSwitcherDraft(ownerId));

  const [mode, setMode] = useState<QuickSwitcherMode>(initialDraft?.mode ?? 'search');
  const [tab, setTab] = useState<QuickSwitcherTab>(initialDraft?.tab ?? 'all');
  const [pills, setPills] = useState<QuickSwitcherFilterPill[]>(initialDraft?.pills ?? []);
  const [query, setQuery] = useState(initialDraft?.query ?? '');
  const [committedQuery, setCommittedQuery] = useState(initialDraft?.query ?? '');
  const [archivedExpanded, setArchivedExpanded] = useState(false);

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  // Keyboard events can arrive before React paints the preceding selection.
  // Event handlers consume this synchronous cursor; state renders the same key.
  const selectedKeyRef = useRef<string | null>(null);
  const queryRef = useRef(initialDraft?.query ?? '');
  const modeRef = useRef<QuickSwitcherMode>(initialDraft?.mode ?? 'search');
  const tabRef = useRef<QuickSwitcherTab>(initialDraft?.tab ?? 'all');
  const pillsRef = useRef<QuickSwitcherFilterPill[]>(initialDraft?.pills ?? []);
  modeRef.current = mode;
  tabRef.current = tab;
  pillsRef.current = pills;

  const chooseKey = useCallback((key: string | null) => {
    selectedKeyRef.current = key;
    setSelectedKey(key);
  }, []);

  const focusInput = useCallback(() => {
    inputRef.current?.focus();
  }, []);

  // Persist draft with 10-minute TTL per owner while open, unless closed by executing a target.
  useEffect(
    () => () => {
      if (!selectedOnClose.current && isDataOwnerGenerationCurrent(owner)) {
        saveQuickSwitcherDraft(ownerId, {
          query: queryRef.current,
          mode: modeRef.current,
          tab: tabRef.current,
          pills: pillsRef.current,
        });
      }
    },
    [owner, ownerId],
  );

  // Auto-resize textarea in Compose mode (1–3 rows up to max-h-24).
  useLayoutEffect(() => {
    if (mode !== 'compose') return;
    const el = inputRef.current;
    if (el instanceof HTMLTextAreaElement) {
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 96)}px`;
    }
  }, [mode, query]);

  const [catalog, setCatalog] = useState<Session[]>([]);
  const [recent, setRecent] = useState<
    Array<{ path: string; lastUsedAt: string; exists: boolean }>
  >([]);
  const [contentMatchState, setContentMatchState] = useState<{
    query: string;
    items: ConversationSearchResultItem[];
  } | null>(null);
  const [deepSearchSpinner, setDeepSearchSpinner] = useState(false);
  const [incomplete, setIncomplete] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);

  const devices = useSwitcherDevices();
  const devicesRef = useRef(devices);
  devicesRef.current = devices;
  const remote = useRemoteProjectSessions();
  const { sessions: knownLocal } = useCCSessions({ includeArchived: 'all' });
  const knownRef = useRef({ local: knownLocal, remote });
  knownRef.current = { local: knownLocal, remote };
  const { aliases } = useProjectAliases();
  const { hiddenProjectKeys } = useHiddenProjects();
  const hiddenRef = useRef(hiddenProjectKeys);
  hiddenRef.current = hiddenProjectKeys;
  const localRunningSnapshot = useSyncExternalStore(
    subscribeRunningSessions,
    readRunningSessionsSnapshot,
    readRunningSessionsSnapshot,
  );
  const remoteActivityRevision = useRemoteSessionActivityRevision();
  const platform = window.electronAPI.platform;
  const deviceSignature = JSON.stringify(devices);
  const unnamedLabel = t('ccAgent.common.unnamedSession');

  useEffect(() => {
    alive.current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enrichFromKnown = (row: Session): Session => {
      const sourceList = row.deviceLinkDeviceId ? knownRef.current.remote : knownRef.current.local;
      const existing = sourceList.find(
        (item) => item.id === row.id && item.deviceLinkDeviceId === row.deviceLinkDeviceId,
      );
      if (!existing) return row;
      return {
        ...row,
        worktreePath: existing.worktreePath ?? row.worktreePath,
        summary: existing.summary ?? row.summary,
      };
    };
    const refresh = async () => {
      const revision = ++generation.current;
      const current = () =>
        alive.current && generation.current === revision && isDataOwnerGenerationCurrent(owner);
      setLoading(true);
      const local = readQuickSwitcherCatalog(
        (cursor) => window.electronAPI.localDb.conversations.catalog(cursor),
        current,
      )
        .then((rows) => ({
          rows: rows?.map((row) => enrichFromKnown(catalogSessionForGrouping(row))) ?? [],
          complete: rows !== null,
        }))
        .catch(() => ({ rows: knownRef.current.local, complete: false }));
      const origins = devicesRef.current
        .filter((d) => d.status !== 'rejected')
        .map(async (device) => {
          try {
            if (device.status !== 'connected') throw new Error('offline');
            const rows = await readQuickSwitcherCatalog(
              async (cursor) =>
                (await window.electronAPI.deviceLink.invoke(
                  device.deviceId,
                  'local-db:conversations:catalog',
                  [cursor],
                )) as QuickSwitcherCatalogPage,
              current,
            );
            return {
              rows:
                rows?.map((row) =>
                  enrichFromKnown(
                    catalogSessionForGrouping({
                      ...row,
                      deviceLinkDeviceId: device.deviceId,
                      deviceLinkDeviceName: device.name,
                    }),
                  ),
                ) ?? [],
              complete: rows !== null,
            };
          } catch {
            return {
              rows: knownRef.current.remote.filter((s) => s.deviceLinkDeviceId === device.deviceId),
              complete: false,
            };
          }
        });
      const pages = new Map<number, { rows: Session[]; complete: boolean }>();
      let pending = origins.length + 2;
      let dirsFailed = false;
      const publish = () => {
        if (!current()) return;
        setCatalog([...pages.values()].flatMap((page) => page.rows));
        setIncomplete(
          pending > 0 || [...pages.values()].some((page) => !page.complete) || dirsFailed,
        );
        setLoading(pending > 0);
      };
      // A slow/offline peer must not hold back already available local results.
      await Promise.all([
        ...[local, ...origins].map(async (request, index) => {
          pages.set(index, await request);
          --pending;
          publish();
        }),
        window.electronAPI.localDb.recentWorkdirs
          .list()
          .catch(() => null)
          .then((dirs) => {
            dirsFailed = dirs === null;
            --pending;
            if (current()) setRecent(dirs ?? []);
            publish();
          }),
      ]);
    };
    const scheduleRefresh = () => {
      ++generation.current;
      clearTimeout(timer);
      timer = setTimeout(() => void refresh(), 150);
    };
    void refresh();
    const offRefresh = onRefresh(scheduleRefresh);
    const metadataChanged = (id: string, patch: Partial<Session>, deviceId?: string) => {
      if (
        [
          'title',
          'status',
          'workingDir',
          'projectDir',
          'workspaceKind',
          'remoteHostId',
          'pinnedAt',
          'userSendAt',
        ].some((key) => key in patch)
      )
        scheduleRefresh();
      else if (
        ('updatedAt' in patch || 'lastActivityAt' in patch) &&
        isDataOwnerGenerationCurrent(owner)
      ) {
        setCatalog((rows) =>
          rows.map((row) =>
            row.id === id && row.deviceLinkDeviceId === deviceId
              ? {
                  ...row,
                  updatedAt: patch.updatedAt ?? row.updatedAt,
                  lastActivityAt:
                    'lastActivityAt' in patch ? patch.lastActivityAt : row.lastActivityAt,
                }
              : row,
          ),
        );
      }
    };
    const offPatch = onPatch((id, patch) => metadataChanged(id, patch));
    const offCreated = window.electronAPI.localDb.sessionsPush?.onCreated((_payload, stamp) => {
      if (isDataOwnerPushCurrent(stamp)) scheduleRefresh();
    });
    const offPatched = window.electronAPI.localDb.sessionsPush?.onPatched(
      ({ sessionId, patch }, stamp) => {
        if (isDataOwnerPushCurrent(stamp)) metadataChanged(sessionId, patch);
      },
    );
    const offRemote = window.electronAPI.deviceLink?.onRemotePush?.((push, stamp) => {
      if (
        !isDeviceLinkRemotePushCurrent(push, stamp) ||
        !devicesRef.current.some((d) => d.deviceId === push.deviceId && d.status === 'connected')
      )
        return;
      if (push.channel === 'local-db:sessions:created') scheduleRefresh();
      if (
        push.channel === 'local-db:sessions:patched' &&
        push.payload &&
        typeof push.payload === 'object' &&
        'patch' in push.payload
      ) {
        const patch = push.payload.patch;
        if (
          patch &&
          typeof patch === 'object' &&
          'sessionId' in push.payload &&
          typeof push.payload.sessionId === 'string'
        )
          metadataChanged(push.payload.sessionId, patch, push.deviceId);
      }
    });
    return () => {
      alive.current = false;
      ++generation.current;
      clearTimeout(timer);
      offRefresh();
      offPatch();
      offCreated?.();
      offPatched?.();
      offRemote?.();
    };
  }, [deviceSignature, owner]);

  const trimmedCommittedQuery = committedQuery.trim();
  const isCommandOnly = pills.some((pill) => pill.kind === 'command');

  // Supplement instant title/project matching with debounced full-text message search + 150ms-delayed Spinner.
  useEffect(() => {
    if (
      mode !== 'search' ||
      isCommandOnly ||
      !trimmedCommittedQuery ||
      !window.electronAPI.localDb.conversations?.search
    ) {
      setContentMatchState(null);
      setDeepSearchSpinner(false);
      return;
    }
    const seq = ++contentSearchGeneration.current;
    let spinnerTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      spinnerTimer = setTimeout(() => {
        if (alive.current && contentSearchGeneration.current === seq) {
          setDeepSearchSpinner(true);
        }
      }, 150);
      void searchConversations(
        {
          query: trimmedCommittedQuery,
          limit: 24,
          semanticMode: 'keyword',
          filters: { status: 'all' },
          unnamedLabel,
        },
        {
          origins: resolveConversationSearchOrigins({
            machineSelection: MACHINE_ALL,
            devices: searchDevicesFromSwitcher(devicesRef.current),
            getSessionDeviceId: (id) => remoteProjectsStore.getSessionDeviceId(id),
          }),
        },
      )
        .then((response) => {
          if (
            !alive.current ||
            contentSearchGeneration.current !== seq ||
            !isDataOwnerGenerationCurrent(owner)
          )
            return;
          clearTimeout(spinnerTimer);
          setDeepSearchSpinner(false);
          setContentMatchState({ query: trimmedCommittedQuery, items: response.results });
        })
        .catch(() => {
          if (alive.current && contentSearchGeneration.current === seq) {
            clearTimeout(spinnerTimer);
            setDeepSearchSpinner(false);
            setContentMatchState(null);
          }
        });
    }, 120);
    return () => {
      ++contentSearchGeneration.current;
      clearTimeout(timer);
      clearTimeout(spinnerTimer);
      setDeepSearchSpinner(false);
    };
  }, [mode, isCommandOnly, trimmedCommittedQuery, deviceSignature, owner, unnamedLabel]);

  const visibleCatalog = useMemo(
    () =>
      catalog.filter(
        (s) =>
          !s.deviceLinkDeviceId ||
          devices.some((d) => d.deviceId === s.deviceLinkDeviceId && d.status !== 'rejected'),
      ),
    [catalog, devices],
  );
  const projects = useMemo(
    () => quickSwitcherProjects(visibleCatalog, aliases, recent, platform),
    [visibleCatalog, aliases, recent, platform],
  );

  const botProfiles = useBotProfiles();
  const botGroupList = useBotGroupList();

  const searchableBots = useMemo<QuickSwitcherBotItem[]>(
    () =>
      botProfiles
        .filter((bot) => bot.status !== 'archived' && bot.status !== 'deleting')
        .map((bot) => ({
          id: bot.id,
          name: bot.name,
          subtitle: bot.description?.trim() || bot.templateId || null,
          route: botOpenRoute(bot),
          activity: bot.createdAt,
        })),
    [botProfiles],
  );

  const searchableBotGroups = useMemo<QuickSwitcherBotGroupItem[]>(
    () =>
      botGroupList.groups.map((group) => ({
        id: group.id,
        name: group.name,
        subtitle: t('bots.group.memberCount', { count: group.members.length, defaultValue: `${group.members.length}` }),
        route: { to: `/bots/groups/${encodeURIComponent(group.id)}` },
        activity: group.updatedAt ?? group.createdAt,
        memberNames: group.members.map((m) => m.name).filter(Boolean),
      })),
    [botGroupList.groups, t],
  );

  // Exclude the currently open route's session from organic switch rows (Claude Desktop `Wv` deduplication).
  const currentSessionKey = useMemo(() => {
    const ccId = /^\/cc-agent\/(?:files\/)?([^/]+)$/.exec(location.pathname)?.[1];
    const botSessionId = /^\/bots\/[^/]+\/session\/([^/]+)$/.exec(location.pathname)?.[1];
    const currentId = ccId ?? botSessionId;
    if (!currentId || currentId === 'new') return null;
    return `${remoteProjectsStore.getSessionDeviceId(currentId) ?? 'local'}:${currentId}`;
  }, [location.pathname]);

  const runningKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const session of visibleCatalog) {
      if (session.deviceLinkDeviceId) {
        if (
          isRemoteSessionActivityActive(
            getRemoteSessionActivity(session.id, session.deviceLinkDeviceId),
          )
        ) {
          keys.add(quickSwitcherSessionKey(session));
        }
      } else if (localRunningSnapshot.get(session.id)?.isRunning) {
        keys.add(quickSwitcherSessionKey(session));
      }
    }
    return keys;
    // remoteActivityRevision represents updates inside getRemoteSessionActivity.
  }, [visibleCatalog, localRunningSnapshot, remoteActivityRevision]);

  const quickActions = useMemo<QuickSwitcherActionDefinition[]>(
    () => [
      {
        id: 'new-chat',
        title: t('ccAgent.quickSwitcher.actions.newChat'),
        subtitle: t('ccAgent.quickSwitcher.actions.newChatSubtitle'),
        keywords: ['new', 'chat', 'task', 'create', '新建', '对话', '任务'],
      },
      {
        id: 'new-dialogue',
        title: t('ccAgent.quickSwitcher.actions.newDialogue'),
        subtitle: t('ccAgent.quickSwitcher.actions.newDialogueSubtitle'),
        keywords: ['standalone', 'dialogue', 'chat', '纯对话', '无项目'],
      },
      {
        id: 'open-settings',
        title: t('ccAgent.quickSwitcher.actions.openSettings'),
        subtitle: t('ccAgent.quickSwitcher.actions.openSettingsSubtitle'),
        keywords: ['settings', 'preferences', 'shortcuts', '设置', '偏好', '快捷键'],
      },
    ],
    [t],
  );

  const composeTargets = useMemo<QuickSwitcherComposeTarget[]>(() => {
    const currentSession = currentSessionKey
      ? visibleCatalog.find((s) => quickSwitcherSessionKey(s) === currentSessionKey)
      : null;
    const currentProject = currentSession
      ? projects.find(
          (p) =>
            p.projectKey === projectIdentityKeyForSession(currentSession) &&
            !isProjectHidden(p.projectKey, hiddenProjectKeys, platform),
        )
      : null;
    const lastWorkspace = getLastCreatedTaskWorkspace(ownerId);
    const savedProject =
      !currentProject && lastWorkspace?.workingDir
        ? projects.find(
            (p) =>
              p.workingDir === lastWorkspace.workingDir &&
              (p.deviceLinkDeviceId ?? null) === (lastWorkspace.deviceId ?? null) &&
              (p.remoteHostId ?? null) === (lastWorkspace.remoteHostId ?? null) &&
              !isProjectHidden(p.projectKey, hiddenProjectKeys, platform),
          ) ?? {
            displayName:
              lastWorkspace.workingDir.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ??
              lastWorkspace.workingDir,
            workingDir: lastWorkspace.workingDir,
            remoteHostId: lastWorkspace.remoteHostId,
            deviceLinkDeviceId: lastWorkspace.deviceId,
            deviceLinkDeviceName: lastWorkspace.deviceName,
          }
        : null;
    const fallbackProject =
      currentProject ??
      savedProject ??
      projects.find((p) => !isProjectHidden(p.projectKey, hiddenProjectKeys, platform)) ??
      null;

    const list: QuickSwitcherComposeTarget[] = [
      {
        id: 'compose-new-chat',
        title: t('ccAgent.quickSwitcher.compose.newChat'),
        subtitle: t('ccAgent.quickSwitcher.compose.newChatSubtitle'),
        workspace: {
          workingDir: null,
          remoteHostId: null,
          deviceLinkDeviceId: null,
          deviceLinkDeviceName: null,
          explicitNoProject: false,
        },
      },
    ];
    if (fallbackProject?.workingDir) {
      const displayProjectPath = formatQuickSwitcherSubtitlePath(fallbackProject.workingDir);
      list.push({
        id: 'compose-in-project',
        title: t('ccAgent.quickSwitcher.compose.inProject', {
          project: fallbackProject.displayName,
        }),
        subtitle: displayProjectPath
          ? t('ccAgent.quickSwitcher.compose.inProjectSubtitle', {
              path: displayProjectPath,
            })
          : '',
        workspace: {
          workingDir: fallbackProject.workingDir,
          remoteHostId: fallbackProject.deviceLinkDeviceId
            ? null
            : (fallbackProject.remoteHostId ?? null),
          deviceLinkDeviceId: fallbackProject.deviceLinkDeviceId ?? null,
          deviceLinkDeviceName: fallbackProject.deviceLinkDeviceName ?? null,
          explicitNoProject: false,
        },
      });
    }
    list.push({
      id: 'compose-dialogue',
      title: t('ccAgent.quickSwitcher.compose.newDialogue'),
      subtitle: t('ccAgent.quickSwitcher.compose.newDialogueSubtitle'),
      workspace: {
        workingDir: null,
        remoteHostId: null,
        deviceLinkDeviceId: null,
        deviceLinkDeviceName: null,
        explicitNoProject: true,
      },
    });
    return list;
  }, [currentSessionKey, visibleCatalog, projects, hiddenProjectKeys, platform, ownerId, t]);

  const effectiveTab: QuickSwitcherTab = useMemo(() => {
    const typePill = pills.find(
      (p): p is Extract<QuickSwitcherFilterPill, { kind: 'type' }> => p.kind === 'type',
    );
    return typePill ? typePill.value : tab;
  }, [tab, pills]);

  const { results, total } = useMemo(() => {
    if (mode === 'compose') {
      const items: QuickSwitcherResult[] = composeTargets.map((target) => ({
        kind: 'compose-target',
        key: `compose:${target.id}`,
        title: target.title,
        score: 0,
        exact: false,
        activity: 0,
        section: 'compose',
        target,
      }));
      return { results: items, total: items.length };
    }
    if (!trimmedCommittedQuery) {
      const emptyItems = buildEmptyQueryResults({
        sessions: visibleCatalog,
        projects,
        hiddenProjectKeys,
        platform,
        unnamedLabel,
        runningKeys,
        currentSessionKey,
        tab,
        pills,
        actions: quickActions,
      });
      return { results: emptyItems, total: emptyItems.length };
    }
    return searchQuickSwitcher({
      query: committedQuery,
      sessions: visibleCatalog,
      projects,
      bots: searchableBots,
      botGroups: searchableBotGroups,
      hiddenProjectKeys,
      platform,
      unnamedLabel,
      contentResults:
        contentMatchState?.query === trimmedCommittedQuery
          ? contentMatchState.items
          : undefined,
      runningKeys,
      currentSessionKey,
      tab,
      pills,
      actions: quickActions,
      archivedExpanded,
    });
  }, [
    mode,
    composeTargets,
    trimmedCommittedQuery,
    committedQuery,
    visibleCatalog,
    projects,
    searchableBots,
    searchableBotGroups,
    hiddenProjectKeys,
    platform,
    unnamedLabel,
    runningKeys,
    currentSessionKey,
    tab,
    pills,
    quickActions,
    contentMatchState,
    archivedExpanded,
  ]);

  const active =
    results.find((result) => result.key === selectedKey) ??
    (selectedKey === null ? results[0] : undefined);

  useEffect(() => {
    // A passive default must not overwrite a newer query or keyboard choice.
    if (queryRef.current === query && selectedKeyRef.current === null && results[0]) {
      byPointerRef.current = false;
      chooseKey(results[0].key);
    }
  }, [chooseKey, query, results, selectedKey]);

  const listId = useId();
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  useEffect(() => {
    if (active && !byPointerRef.current) {
      rowRefs.current.get(active.key)?.scrollIntoView({ block: 'nearest' });
    }
  }, [active]);

  const clearAllInput = useCallback(() => {
    ++selectionGeneration.current;
    queryRef.current = '';
    setQuery('');
    setCommittedQuery('');
    setPills([]);
    setArchivedExpanded(false);
    clearQuickSwitcherDraft(ownerId);
    byPointerRef.current = false;
    chooseKey(null);
    setError(null);
    focusInput();
  }, [chooseKey, focusInput, ownerId]);

  const switchMode = useCallback(
    (nextMode: QuickSwitcherMode) => {
      ++selectionGeneration.current;
      if (nextMode === 'search') {
        const folded = queryRef.current.replace(/\r?\n+/g, ' ');
        queryRef.current = folded;
        setQuery(folded);
        setCommittedQuery(folded);
      }
      setMode(nextMode);
      byPointerRef.current = false;
      chooseKey(null);
      setError(null);
      queueMicrotask(() => {
        const el = document.getElementById('quick-switcher-input');
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          el.focus();
          const len = el.value.length;
          el.setSelectionRange(len, len);
        }
      });
    },
    [chooseKey],
  );

  async function select(result: QuickSwitcherResult) {
    if (result.kind === 'archived-toggle') {
      setArchivedExpanded(true);
      byPointerRef.current = false;
      chooseKey(null);
      focusInput();
      return;
    }

    if (openingRef.current || !isDataOwnerGenerationCurrent(owner)) return;

    if (result.kind === 'action') {
      selectedOnClose.current = true;
      clearQuickSwitcherDraft(ownerId);
      if (result.action.id === 'open-settings') {
        close();
        navigate('/settings');
        return;
      }
      if (result.action.id === 'new-dialogue') {
        resetDraftWorkspaceTargets?.({ explicitNoProject: true });
      }
      revealSidebar();
      close();
      navigate('/cc-agent/new');
      return;
    }

    if (result.kind === 'bot') {
      selectedOnClose.current = true;
      clearQuickSwitcherDraft(ownerId);
      revealSidebar();
      close();
      navigate(result.bot.route.to, result.bot.route.state ? { state: result.bot.route.state } : undefined);
      return;
    }

    if (result.kind === 'bot-group') {
      selectedOnClose.current = true;
      clearQuickSwitcherDraft(ownerId);
      revealSidebar();
      close();
      navigate(result.group.route.to);
      return;
    }

    if (result.kind === 'compose-target') {
      const promptText = queryRef.current.trim();
      selectedOnClose.current = true;
      clearQuickSwitcherDraft(ownerId);
      if (promptText) {
        saveDraft(NEW_MAKER_DRAFT_KEY, {
          text: plainTextToTiptapDoc(promptText),
          attachments: [],
          focusAtEnd: true,
        });
      }
      const { workspace } = result.target;
      if (workspace.explicitNoProject) {
        resetDraftWorkspaceTargets?.({ explicitNoProject: true });
      } else if (workspace.workingDir) {
        patchDraft({
          workingDir: workspace.workingDir,
          remoteHostId: workspace.remoteHostId,
          deviceLinkDeviceId: workspace.deviceLinkDeviceId,
          deviceLinkDeviceName: workspace.deviceLinkDeviceName,
        });
        rememberCreatedTaskWorkspace(ownerId, {
          deviceId: workspace.deviceLinkDeviceId,
          deviceName: workspace.deviceLinkDeviceName,
          remoteHostId: workspace.remoteHostId,
          workingDir: workspace.workingDir,
        });
        setSelectedMachineIdTransient([workspace.deviceLinkDeviceId ?? MACHINE_LOCAL]);
      }
      revealSidebar();
      close();
      navigate('/cc-agent/new');
      return;
    }

    openingRef.current = true;
    setOpening(true);
    setError(null);
    const revision = generation.current;
    const selection = ++selectionGeneration.current;
    const current = () =>
      alive.current &&
      revision === generation.current &&
      selection === selectionGeneration.current &&
      isDataOwnerGenerationCurrent(owner);
    try {
      const candidate =
        result.kind === 'session'
          ? result.session
          : projectSwitchTarget(result.project, currentSessionKey);
      let session: Session | null = null;
      if (candidate) {
        const deviceId = candidate.deviceLinkDeviceId;
        if (
          deviceId &&
          !devicesRef.current.some((d) => d.deviceId === deviceId && d.status === 'connected')
        )
          throw new Error('offline');
        // Read from the explicitly selected origin, never the ambiguous bare-id router.
        session = deviceId
          ? ((await window.electronAPI.deviceLink.invoke(deviceId, 'local-db:sessions:get', [
              candidate.id,
            ])) as Session)
          : await window.electronAPI.localDb.sessions.get(candidate.id);
        if (!current()) return;
        if (
          deviceId &&
          !devicesRef.current.some((d) => d.deviceId === deviceId && d.status === 'connected')
        )
          throw new Error('offline');
        if (!session || session.id !== candidate.id || session.status === 'deleted')
          throw new Error('missing');
        session = {
          ...session,
          deviceLinkDeviceId: deviceId,
          deviceLinkDeviceName: candidate.deviceLinkDeviceName,
        };
        if (
          result.kind === 'project' &&
          projectKeyComparisonKey(projectIdentityKeyForSession(session), platform) !==
            projectKeyComparisonKey(result.project.projectKey, platform)
        )
          throw new Error('changed');
        const routedOrigin = remoteProjectsStore.getSessionDeviceId(session.id);
        if (routedOrigin && routedOrigin !== deviceId) throw new Error('ambiguous origin');
      }
      const project =
        result.kind === 'project'
          ? result.project
          : (projects.find(
              (p) => p.projectKey === projectIdentityKeyForSession(session ?? result.session),
            ) ?? null);
      if (
        project &&
        isProjectHidden(project.projectKey, hiddenRef.current, platform) &&
        result.kind === 'project'
      )
        throw new Error('changed');
      const route = session ? await resolveSessionRoute(session.id, session) : '/cc-agent/new';
      if (!current()) return;
      if (!session && project) {
        const currentDirs = await window.electronAPI.localDb.recentWorkdirs.list();
        if (!current()) return;
        if (
          !currentDirs.some(
            (dir) =>
              dir.exists &&
              projectKeyComparisonKey(projectIdentityKey('local', dir.path, null), platform) ===
                projectKeyComparisonKey(project.projectKey, platform),
          )
        )
          throw new Error('missing');
        patchDraft({
          workingDir: project.workingDir,
          remoteHostId: project.remoteHostId,
          deviceLinkDeviceId: project.deviceLinkDeviceId,
          deviceLinkDeviceName: project.deviceLinkDeviceName,
        });
      }
      if (session?.deviceLinkDeviceId) {
        remoteProjectsStore.mergeDeviceSessions(
          session.deviceLinkDeviceId,
          session.deviceLinkDeviceName ?? '',
          [session],
          session.status === 'archived' ? 'archived' : 'active',
        );
        remoteProjectsStore.pinSessionOrigin(session.deviceLinkDeviceId, session.id);
      }
      setSelectedMachineIdTransient([
        session?.deviceLinkDeviceId ?? project?.deviceLinkDeviceId ?? MACHINE_LOCAL,
      ]);
      selectedOnClose.current = true;
      clearQuickSwitcherDraft(ownerId);
      revealSidebar();
      close();
      const contentHit = result.kind === 'session' ? result.contentHit : null;
      if (session && contentHit) {
        navigate(route, {
          state: {
            searchJump: {
              kind: 'conversation-search',
              sessionId: session.id,
              messageId: contentHit.messageId,
              messageClientId: contentHit.messageClientId,
            },
          },
        });
      } else {
        navigate(route);
      }
      requestQuickSwitcherFocus({ kind: result.kind, route, session, project });
    } catch (cause) {
      const code = extractIpcError(cause)?.code;
      const reason =
        code === 'NOT_FOUND'
          ? 'missing'
          : code === 'PERMISSION_DENIED'
            ? 'access'
            : cause instanceof Error && ['offline', 'missing', 'changed'].includes(cause.message)
              ? cause.message
              : 'unavailable';
      if (current()) setError(t(`ccAgent.quickSwitcher.${reason}`));
    } finally {
      openingRef.current = false;
      if (alive.current) setOpening(false);
    }
  }

  const placeholderText =
    mode === 'compose'
      ? t('ccAgent.quickSwitcher.placeholderCompose')
      : pills.length > 0 || tab !== 'all'
        ? t('ccAgent.quickSwitcher.placeholderFiltered')
        : t('ccAgent.quickSwitcher.placeholder');

  const handleInputChange = (rawValue: string) => {
    ++selectionGeneration.current;
    setError(null);
    setArchivedExpanded(false);
    byPointerRef.current = false;

    if (mode === 'search' && !composing.current) {
      const parsed = consumeQuickSwitcherPrefix(rawValue, pillsRef.current);
      if (parsed.consumed) {
        setPills(parsed.pills);
        queryRef.current = parsed.query;
        setQuery(parsed.query);
        setCommittedQuery(parsed.query);
        chooseKey(null);
        return;
      }
    }

    queryRef.current = rawValue;
    setQuery(rawValue);
    if (!composing.current) {
      setCommittedQuery(rawValue);
    }
    chooseKey(null);
  };

  const handleInputKeyDown = (
    event: React.KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>,
  ) => {
    if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Tab') {
      event.preventDefault();
      switchMode(mode === 'search' ? 'compose' : 'search');
      return;
    }
    if (event.key === 'Backspace' && queryRef.current.length === 0) {
      if (mode === 'compose') {
        event.preventDefault();
        switchMode('search');
        return;
      }
      if (pills.length > 0) {
        event.preventDefault();
        ++selectionGeneration.current;
        setPills((prev) => prev.slice(0, -1));
        setArchivedExpanded(false);
        chooseKey(null);
        return;
      }
    }
    if (
      mode === 'search' &&
      queryRef.current.length === 0 &&
      !isCommandOnly &&
      (event.key === 'ArrowLeft' || event.key === 'ArrowRight')
    ) {
      event.preventDefault();
      const idx = QUICK_SWITCHER_TABS.indexOf(effectiveTab);
      const delta = event.key === 'ArrowRight' ? 1 : -1;
      const nextTab =
        QUICK_SWITCHER_TABS[(idx + delta + QUICK_SWITCHER_TABS.length) % QUICK_SWITCHER_TABS.length]!;
      ++selectionGeneration.current;
      setPills((prev) => prev.filter((p) => p.kind !== 'type'));
      setTab(nextTab);
      setArchivedExpanded(false);
      byPointerRef.current = false;
      chooseKey(null);
      return;
    }
    if (
      mode === 'search' &&
      queryRef.current.length === 0 &&
      (event.key === 'Home' || event.key === 'End')
    ) {
      if (results.length > 0) {
        event.preventDefault();
        byPointerRef.current = false;
        const target = event.key === 'Home' ? results[0] : results[results.length - 1];
        chooseKey(target?.key ?? null);
      }
      return;
    }
    if (
      mode === 'search' &&
      !isCommandOnly &&
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      /^[1-5]$/.test(event.key)
    ) {
      const targetTab = QUICK_SWITCHER_TABS[Number(event.key) - 1];
      if (targetTab) {
        event.preventDefault();
        ++selectionGeneration.current;
        setPills((prev) => prev.filter((p) => p.kind !== 'type'));
        setTab(targetTab);
        setArchivedExpanded(false);
        byPointerRef.current = false;
        chooseKey(null);
        return;
      }
    }
    if (queryRef.current !== query) return;
    const currentChoice =
      results.find((result) => result.key === selectedKeyRef.current) ??
      (selectedKeyRef.current === null ? results[0] : undefined);
    const isNext =
      event.key === 'ArrowDown' || (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'n');
    const isPrev =
      event.key === 'ArrowUp' || (event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === 'p');
    if (isNext || isPrev) {
      event.preventDefault();
      if (results.length === 0) return;
      byPointerRef.current = false;
      const index = currentChoice ? results.indexOf(currentChoice) : -1;
      const next =
        index < 0
          ? isNext
            ? 0
            : results.length - 1
          : (index + (isNext ? 1 : -1) + results.length) % results.length;
      chooseKey(results[next]?.key ?? null);
    } else if (event.key === 'Enter') {
      if (mode === 'compose' && event.shiftKey) return;
      event.preventDefault();
      if (currentChoice) void select(currentChoice);
    }
  };

  const nowMs = Date.now();
  const statusMessage =
    error ??
    (incomplete
      ? t('ccAgent.quickSwitcher.incomplete')
      : total > 24
        ? t('ccAgent.quickSwitcher.refine')
        : '');

  return (
    <Dialog.Portal>
      <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" onClick={close} />
      <Dialog.Content
        onClick={(event) => {
          if (
            !(
              event.target instanceof Element &&
              event.target.closest('button, a, input, textarea, [role="option"], [role="tab"]')
            )
          ) {
            focusInput();
          }
        }}
        className="modal-panel fixed inset-x-0 top-[clamp(3.5rem,13vh,7rem)] z-modal mx-auto flex h-[min(500px,72vh)] w-[min(600px,calc(100vw-32px))] flex-col overflow-hidden p-0 text-[var(--text-primary)] outline-none"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          focusInput();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!selectedOnClose.current) {
            const previous = priorFocusRef.current?.deref();
            queueMicrotask(() => {
              if (previous && previous.isConnected) previous.focus();
            });
          }
        }}
        onEscapeKeyDown={(event) => {
          if (composing.current || event.isComposing) event.preventDefault();
        }}
      >
        <Dialog.Title className="sr-only">{t('ccAgent.quickSwitcher.title')}</Dialog.Title>
        <Dialog.Description className="sr-only">{t('ccAgent.quickSwitcher.hint')}</Dialog.Description>

        {/* Unified Header: Search / Quick-Compose Bar + Type Filter Pills */}
        <div className="shrink-0 border-b border-[var(--border-default)]">
          <div className="flex min-h-12 items-start gap-3 px-4 pb-2.5 pt-3.5">
            <div className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center text-[var(--text-secondary)]">
              {mode === 'compose' ? (
                <MessageSquarePlus size={17} className="text-[var(--text-primary)]" />
              ) : deepSearchSpinner ? (
                <Spinner size={16} />
              ) : (
                <Search size={17} />
              )}
            </div>

            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              {mode === 'compose' && (
                <Badge size="sm" tone="neutral">
                  {t('ccAgent.quickSwitcher.footer.compose')}
                </Badge>
              )}

              {mode === 'search' &&
                pills.map((pill, index) => (
                  <span
                    key={`${pill.kind}:${pill.label}`}
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--border-default)] bg-[var(--surface-chip)] py-0.5 pl-2.5 pr-1 text-12 font-medium leading-[1.33] text-[var(--text-primary)]"
                  >
                    <span>{pill.label}</span>
                    <button
                      type="button"
                      aria-label={t('ccAgent.quickSwitcher.removeFilter', { label: pill.label })}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        ++selectionGeneration.current;
                        setPills((prev) => prev.filter((_, i) => i !== index));
                        setArchivedExpanded(false);
                        chooseKey(null);
                        focusInput();
                      }}
                      className={`inline-flex h-3.5 w-3.5 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] ${CHAT_COLOR_TRANSITION_CLASS} ${CHAT_FOCUS_CLASS}`}
                    >
                      <X size={10} />
                    </button>
                  </span>
                ))}

              {mode === 'compose' ? (
                <textarea
                  id="quick-switcher-input"
                  ref={(node) => {
                    inputRef.current = node;
                  }}
                  rows={1}
                  role="combobox"
                  aria-expanded
                  aria-controls={listId}
                  aria-autocomplete="list"
                  aria-activedescendant={active ? `${listId}-${results.indexOf(active)}` : undefined}
                  aria-label={t('ccAgent.quickSwitcher.title')}
                  placeholder={placeholderText}
                  value={query}
                  className="max-h-24 min-h-6 min-w-[140px] flex-1 resize-none bg-transparent py-0.5 text-15 leading-[1.4] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-placeholder)]"
                  onCompositionStart={() => {
                    composing.current = true;
                  }}
                  onCompositionEnd={() => {
                    composing.current = false;
                    setCommittedQuery(queryRef.current);
                  }}
                  onChange={(event) => handleInputChange(event.target.value)}
                  onKeyDown={handleInputKeyDown}
                />
              ) : (
                <input
                  id="quick-switcher-input"
                  ref={(node) => {
                    inputRef.current = node;
                  }}
                  role="combobox"
                  aria-expanded
                  aria-controls={listId}
                  aria-autocomplete="list"
                  aria-activedescendant={active ? `${listId}-${results.indexOf(active)}` : undefined}
                  aria-label={t('ccAgent.quickSwitcher.title')}
                  placeholder={placeholderText}
                  value={query}
                  className="min-h-6 min-w-[140px] flex-1 bg-transparent py-0.5 text-15 leading-[1.4] text-[var(--text-primary)] outline-none placeholder:text-[var(--text-placeholder)]"
                  onCompositionStart={() => {
                    composing.current = true;
                  }}
                  onCompositionEnd={(event) => {
                    composing.current = false;
                    const value = event.currentTarget.value;
                    queryRef.current = value;
                    const parsed = consumeQuickSwitcherPrefix(value, pillsRef.current);
                    if (parsed.consumed) {
                      setPills(parsed.pills);
                      queryRef.current = parsed.query;
                      setQuery(parsed.query);
                      setCommittedQuery(parsed.query);
                      chooseKey(null);
                    } else {
                      setQuery(value);
                      setCommittedQuery(value);
                    }
                  }}
                  onChange={(event) => handleInputChange(event.target.value)}
                  onKeyDown={handleInputKeyDown}
                />
              )}
            </div>

            <div className="mt-0.5 flex h-5 shrink-0 items-center">
              {query.length > 0 || pills.length > 0 ? (
                <Tip text={t('ccAgent.quickSwitcher.clear')} side="bottom">
                  <button
                    type="button"
                    aria-label={t('ccAgent.quickSwitcher.clear')}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={clearAllInput}
                    className={`inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] ${CHAT_COLOR_TRANSITION_CLASS} ${CHAT_FOCUS_CLASS}`}
                  >
                    <X size={11} strokeWidth={2.25} />
                  </button>
                </Tip>
              ) : (
                <span
                  aria-hidden="true"
                  className="hidden select-none items-center gap-1.5 text-11 text-[var(--text-tertiary)] sm:inline-flex"
                >
                  <Kbd>Tab</Kbd>
                  <span>
                    {t(
                      mode === 'search'
                        ? 'ccAgent.quickSwitcher.footer.compose'
                        : 'ccAgent.quickSwitcher.footer.search',
                    )}
                  </span>
                </span>
              )}
            </div>
          </div>

          {mode === 'search' && !isCommandOnly && (
            <div
              role="tablist"
              aria-label={t('ccAgent.quickSwitcher.title')}
              className="flex items-center gap-1 overflow-x-auto px-4 pb-2.5 pt-0"
            >
              {QUICK_SWITCHER_TABS.map((tabId) => {
                const isSelected = effectiveTab === tabId;
                return (
                  <button
                    key={tabId}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    tabIndex={-1}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      ++selectionGeneration.current;
                      setPills((prev) => prev.filter((p) => p.kind !== 'type'));
                      setTab(tabId);
                      setArchivedExpanded(false);
                      byPointerRef.current = false;
                      chooseKey(null);
                      focusInput();
                    }}
                    className={`shrink-0 cursor-pointer select-none rounded-full px-2.5 py-1 text-12 leading-[1.33] ${
                      isSelected
                        ? 'bg-[var(--surface-chip)] font-medium text-[var(--text-primary)]'
                        : 'text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-secondary)]'
                    } ${CHAT_COLOR_TRANSITION_CLASS} ${CHAT_FOCUS_CLASS}`}
                  >
                    {t(`ccAgent.quickSwitcher.tabs.${tabId}`)}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Results List */}
        <div
          id={listId}
          role="listbox"
          aria-label={t('ccAgent.quickSwitcher.title')}
          aria-busy={loading || opening}
          className="min-h-0 flex-1 overflow-y-auto px-2 py-1.5 [scrollbar-gutter:stable]"
        >
          {results.map((result, index) => {
            const prevSection: QuickSwitcherSectionId | undefined = results[index - 1]?.section;
            const showSectionHeader =
              Boolean(result.section) &&
              result.section !== prevSection &&
              result.kind !== 'archived-toggle';

            const isSelected = result.key === active?.key;
            const Icon =
              result.kind === 'project'
                ? Folder
                : result.kind === 'bot'
                  ? Bot
                  : result.kind === 'bot-group'
                    ? Users
                    : result.kind === 'action'
                      ? result.action.id === 'open-settings'
                        ? Settings
                        : Plus
                      : result.kind === 'compose-target'
                        ? Send
                        : result.kind === 'archived-toggle'
                          ? Archive
                          : MessageSquare;

            const isTileIcon =
              result.kind === 'project' ||
              result.kind === 'bot' ||
              result.kind === 'bot-group' ||
              result.kind === 'action' ||
              result.kind === 'compose-target';

            const timeBucket =
              (result.kind === 'session' || result.kind === 'project') && result.activity > 0
                ? quickSwitcherTimeBucket(result.activity, nowMs)
                : null;

            const titleSegments = splitHighlightedByIndices(result.title, result.titleIndices);
            const hasTitleHighlight = Boolean(result.titleIndices && result.titleIndices.length > 0);

            const snippetSegments =
              result.kind === 'session' && result.contentHit?.preview
                ? splitHighlightedSnippet(result.contentHit.preview, trimmedCommittedQuery)
                : null;

            const hiddenProject =
              result.kind === 'session' &&
              isProjectHidden(
                projectIdentityKeyForSession(result.session) ?? '',
                hiddenProjectKeys,
                platform,
              );

            const projectBadge =
              result.kind === 'session'
                ? hiddenProject || result.session.workspaceKind === 'dialogue'
                  ? t('ccAgent.sidebar.dialogues')
                  : result.projectName
                : result.kind === 'project'
                  ? (result.project.deviceLinkDeviceName ?? result.project.remoteHostId)
                  : null;

            const secondarySubtitle =
              result.kind === 'action'
                ? result.action.subtitle
                : result.kind === 'compose-target'
                  ? result.target.subtitle
                  : result.kind === 'bot'
                    ? result.bot.subtitle
                    : result.kind === 'bot-group'
                      ? result.group.subtitle
                      : result.kind === 'project'
                        ? formatQuickSwitcherSubtitlePath(result.project.workingDir)
                        : null;

            return (
              <div key={result.key}>
                {showSectionHeader && result.section && (
                  <div
                    className={`select-none px-2.5 pb-1 ${
                      index === 0 ? 'pt-1' : 'pt-3'
                    } text-11 font-medium leading-[1.33] text-[var(--text-tertiary)]`}
                  >
                    {t(`ccAgent.quickSwitcher.sections.${result.section}`)}
                  </div>
                )}
                <div
                  id={`${listId}-${index}`}
                  role="option"
                  aria-selected={isSelected}
                  ref={(node) => {
                    if (node) rowRefs.current.set(result.key, node);
                    else rowRefs.current.delete(result.key);
                  }}
                  onMouseMove={(event) => {
                    const prev = lastPointerPosRef.current;
                    if (prev && prev.x === event.clientX && prev.y === event.clientY) return;
                    lastPointerPosRef.current = { x: event.clientX, y: event.clientY };
                    byPointerRef.current = true;
                    if (selectedKeyRef.current !== result.key) chooseKey(result.key);
                  }}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => void select(result)}
                  className={`flex cursor-pointer select-none items-center gap-3 rounded-[10px] px-2.5 py-2 ${
                    isSelected ? 'bg-[var(--surface-hover)]' : ''
                  } ${CHAT_COLOR_TRANSITION_CLASS}`}
                >
                  <div
                    className={`relative flex h-7 w-7 shrink-0 items-center justify-center rounded-lg ${
                      isTileIcon
                        ? 'bg-[var(--surface-chip)] text-[var(--text-primary)]'
                        : isSelected
                          ? 'text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)]'
                    } ${CHAT_COLOR_TRANSITION_CLASS}`}
                  >
                    <Icon size={15} strokeWidth={1.85} />
                    {result.kind === 'session' && result.isRunning && (
                      <span
                        aria-hidden="true"
                        className="session-status-breathing absolute bottom-0.5 right-0.5 h-2 w-2 rounded-full bg-[var(--warning-accent)] ring-2 ring-[var(--confirm-bg)]"
                      />
                    )}
                    {result.kind === 'session' &&
                      !result.isRunning &&
                      result.session.status === 'archived' && (
                        <span
                          aria-hidden="true"
                          className="absolute bottom-0.5 right-0.5 h-1.5 w-1.5 rounded-full bg-[var(--text-tertiary)] ring-2 ring-[var(--confirm-bg)]"
                        />
                      )}
                  </div>

                  <div className="min-w-0 flex-1">
                    {result.kind === 'archived-toggle' ? (
                      <div className="truncate text-13 font-medium leading-[1.4] text-[var(--text-secondary)]">
                        {t('ccAgent.quickSwitcher.archivedCollapse', { count: result.count })}
                      </div>
                    ) : (
                      <>
                        <div className="flex items-center gap-2">
                          <div
                            className={`min-w-0 truncate text-14 leading-[1.4] ${
                              isTileIcon ? 'font-medium' : ''
                            }`}
                          >
                            {hasTitleHighlight ? (
                              <HighlightedText
                                segments={titleSegments}
                                baseClassName="text-[var(--text-secondary)]"
                                matchClassName="font-semibold text-[var(--text-primary)]"
                              />
                            ) : (
                              <span className="text-[var(--text-primary)]">{result.title}</span>
                            )}
                          </div>
                          {projectBadge && (
                            <Badge size="xs" tone="neutral" className="max-w-[180px] truncate">
                              {projectBadge}
                            </Badge>
                          )}
                          {result.kind === 'session' && result.worktreeBranch && (
                            <Badge size="xs" tone="outline" mono className="max-w-[140px] truncate">
                              {result.worktreeBranch}
                            </Badge>
                          )}
                          {result.kind === 'session' && result.session.deviceLinkDeviceName && (
                            <span className="max-w-[120px] shrink-0 truncate text-11 leading-[1.33] text-[var(--text-tertiary)]">
                              {result.session.deviceLinkDeviceName}
                            </span>
                          )}
                        </div>
                        {snippetSegments && snippetSegments.length > 0 && (
                          <div className="mt-0.5 truncate text-12 leading-[1.35] text-[var(--text-tertiary)]">
                            <span>“</span>
                            <HighlightedText
                              segments={snippetSegments}
                              baseClassName="text-[var(--text-tertiary)]"
                              matchClassName="font-medium text-[var(--text-primary)]"
                            />
                            <span>”</span>
                          </div>
                        )}
                        {!snippetSegments && secondarySubtitle && (
                          <div className="mt-0.5 truncate text-12 leading-[1.35] text-[var(--text-tertiary)]">
                            {secondarySubtitle}
                          </div>
                        )}
                      </>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap text-11 tabular-nums leading-[1.33] text-[var(--text-tertiary)]">
                    {timeBucket && (
                      <span className={isSelected ? 'text-[var(--text-secondary)]' : undefined}>
                        {t(`ccAgent.quickSwitcher.time.${timeBucket}`)}
                      </span>
                    )}
                    <span
                      aria-hidden="true"
                      className="inline-block w-3.5 shrink-0 text-right text-12 leading-none text-[var(--text-secondary)]"
                    >
                      {isSelected ? '↵' : null}
                    </span>
                  </div>
                </div>
              </div>
            );
          })}

          {results.length === 0 && (
            <div className="flex h-full min-h-[180px] flex-col items-center justify-center gap-2.5 px-6 text-center">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-[var(--surface-chip)] text-[var(--text-tertiary)]">
                {loading ? <Spinner size={16} /> : <Search size={16} />}
              </div>
              <p className="max-w-sm text-13 leading-[1.45] text-[var(--text-secondary)]">
                {t(
                  trimmedCommittedQuery || loading
                    ? loading
                      ? 'ccAgent.quickSwitcher.loading'
                      : 'ccAgent.quickSwitcher.noResults'
                    : 'ccAgent.quickSwitcher.hint',
                )}
              </p>
            </div>
          )}
        </div>

        {/* Footer Shortcut Bar */}
        <div className="flex shrink-0 select-none items-center justify-between gap-3 border-t border-[var(--border-default)] px-4 py-2 text-11 leading-[1.33] text-[var(--text-tertiary)]">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5">
              <Kbd>↑↓</Kbd>
              <span>{t('ccAgent.quickSwitcher.footer.select')}</span>
            </span>
            {mode === 'search' && !isCommandOnly && (
              <span className="inline-flex items-center gap-1.5">
                <Kbd>←→</Kbd>
                <span>{t('ccAgent.quickSwitcher.footer.type')}</span>
              </span>
            )}
            <span className="inline-flex items-center gap-1.5">
              <Kbd>Tab</Kbd>
              <span>
                {t(
                  mode === 'search'
                    ? 'ccAgent.quickSwitcher.footer.compose'
                    : 'ccAgent.quickSwitcher.footer.search',
                )}
              </span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Kbd>↵</Kbd>
              <span>
                {t(
                  mode === 'search'
                    ? 'ccAgent.quickSwitcher.footer.open'
                    : 'ccAgent.quickSwitcher.footer.send',
                )}
              </span>
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Kbd>Esc</Kbd>
              <span>{t('ccAgent.quickSwitcher.footer.close')}</span>
            </span>
          </div>
          <div
            role="status"
            className="min-w-0 truncate text-right text-11 leading-[1.33] text-[var(--text-secondary)]"
          >
            {statusMessage}
          </div>
        </div>
      </Dialog.Content>
    </Dialog.Portal>
  );
}
