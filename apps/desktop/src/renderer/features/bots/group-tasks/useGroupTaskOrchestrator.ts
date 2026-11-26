import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  GroupBlackboard,
  GroupBlackboardManualUpdate,
  GroupOrchestratorChangedEvent,
} from '@cindy/maker-shared/groupTaskOrchestration';
import { toast } from '@/lib/toast';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';

export interface GroupOrchestratorBridge {
  getBlackboard: (input: {
    groupId: string;
    projectDir?: string | null;
  }) => Promise<GroupBlackboard | null>;
  updateBlackboard: (input: {
    groupId: string;
    projectDir?: string | null;
    patch: GroupBlackboardManualUpdate;
  }) => Promise<GroupBlackboard | null>;
  runSlashAction: (input: {
    groupId: string;
    threadRootId?: string | null;
    command: string;
    projectDir?: string | null;
  }) => Promise<{
    ok: boolean;
    message?: string;
    blackboard?: GroupBlackboard | null;
    errorCode?: string;
  }>;
  resetSession: (input: {
    groupId: string;
    threadRootId?: string | null;
    projectDir?: string | null;
  }) => Promise<GroupBlackboard | null>;
  onChanged: (callback: (event: GroupOrchestratorChangedEvent) => void) => () => void;
}

export function getGroupOrchestratorApi(): GroupOrchestratorBridge | null {
  if (typeof window === 'undefined') return null;
  const api = (
    window as unknown as {
      electronAPI?: { maker?: { groupOrchestrator?: GroupOrchestratorBridge } };
    }
  ).electronAPI?.maker?.groupOrchestrator;
  return api ?? null;
}

export interface UseGroupTaskOrchestratorParams {
  groupId: string | undefined;
  projectDir: string | null | undefined;
  openThreadRootId?: string | null;
}

export interface UseGroupTaskOrchestratorResult {
  available: boolean;
  blackboard: GroupBlackboard | null;
  hasActiveSignal: boolean;
  isBlackboardOpen: boolean;
  busy: boolean;
  toggleBlackboard: () => void;
  closeBlackboard: () => void;
  resetSession: () => Promise<void>;
  shareBlackboard: () => Promise<void>;
  updateBlackboard: (patch: GroupBlackboardManualUpdate) => Promise<void>;
}

/**
 * Lightweight hook managing the single group-wide shared blackboard (`bot-groups/<groupId>/blackboard.json`)
 * and context epoch reset (`/new`), without hijacking the main lobby composer or thread panel.
 */
export function useGroupTaskOrchestrator({
  groupId,
  projectDir,
  openThreadRootId,
}: UseGroupTaskOrchestratorParams): UseGroupTaskOrchestratorResult {
  const { t } = useTranslation();
  const [blackboard, setBlackboard] = useState<GroupBlackboard | null>(null);
  const [isBlackboardOpen, setIsBlackboardOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const refreshBlackboard = useCallback(async () => {
    const api = getGroupOrchestratorApi();
    if (!api || !groupId) {
      setBlackboard(null);
      return;
    }
    const owner = getDataOwnerGeneration();
    try {
      const loaded = await api.getBlackboard({ groupId, projectDir });
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner)) return;
      setBlackboard(loaded);
    } catch {
      // Non-fatal: group chat works normally even if blackboard file cannot be read yet.
    }
  }, [groupId, projectDir]);

  useEffect(() => {
    setBlackboard(null);
    setIsBlackboardOpen(false);
    void refreshBlackboard();
  }, [groupId, refreshBlackboard]);

  useEffect(() => {
    const api = getGroupOrchestratorApi();
    if (!api || !groupId) return undefined;
    return api.onChanged((event) => {
      if (event.groupId !== groupId) return;
      if (event.kind === 'open-blackboard') {
        setIsBlackboardOpen(true);
      }
      void refreshBlackboard();
    });
  }, [groupId, refreshBlackboard]);

  const toggleBlackboard = useCallback(() => {
    setIsBlackboardOpen((prev) => {
      const next = !prev;
      if (next) void refreshBlackboard();
      return next;
    });
  }, [refreshBlackboard]);

  const closeBlackboard = useCallback(() => {
    setIsBlackboardOpen(false);
  }, []);

  const resetSession = useCallback(async () => {
    const api = getGroupOrchestratorApi();
    if (!api || !groupId || busy) return;
    setBusy(true);
    try {
      const updated = await api.resetSession({
        groupId,
        threadRootId: openThreadRootId ?? null,
        projectDir,
      });
      if (mountedRef.current && updated) {
        setBlackboard(updated);
        toast.success(t('bots.groupTasks.blackboard.resetSuccess'));
      }
    } catch {
      if (mountedRef.current) {
        toast.error(t('bots.groupTasks.errors.actionFailed'));
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [busy, groupId, openThreadRootId, projectDir, t]);

  const shareBlackboard = useCallback(async () => {
    const api = getGroupOrchestratorApi();
    if (!api || !groupId || busy) return;
    setBusy(true);
    try {
      const result = await api.runSlashAction({
        groupId,
        threadRootId: openThreadRootId ?? null,
        command: '/blackboard share',
        projectDir,
      });
      if (!mountedRef.current) return;
      if (!result.ok) {
        toast.error(result.message || t('bots.groupTasks.errors.actionFailed'));
        return;
      }
      if (result.blackboard) setBlackboard(result.blackboard);
    } catch {
      if (mountedRef.current) {
        toast.error(t('bots.groupTasks.errors.actionFailed'));
      }
    } finally {
      if (mountedRef.current) setBusy(false);
    }
  }, [busy, groupId, openThreadRootId, projectDir, t]);

  const updateBlackboard = useCallback(
    async (patch: GroupBlackboardManualUpdate) => {
      const api = getGroupOrchestratorApi();
      if (!api || !groupId) return;
      try {
        const updated = await api.updateBlackboard({
          groupId,
          projectDir,
          patch,
        });
        if (mountedRef.current && updated) {
          setBlackboard(updated);
        }
      } catch {
        if (mountedRef.current) {
          toast.error(t('bots.groupTasks.errors.actionFailed'));
        }
      }
    },
    [groupId, projectDir, t],
  );

  const hasActiveSignal = useMemo(() => {
    if (!blackboard) return false;
    return (
      blackboard.activeStreams.some((s) => s.status !== 'done') ||
      blackboard.pendingFinalization.moCi.length > 0 ||
      blackboard.pendingFinalization.moDoc.length > 0 ||
      blackboard.pendingFinalization.moGit.length > 0 ||
      blackboard.todos.some((todo) => !todo.done)
    );
  }, [blackboard]);

  return {
    available: Boolean(groupId && getGroupOrchestratorApi()),
    blackboard,
    hasActiveSignal,
    isBlackboardOpen,
    busy,
    toggleBlackboard,
    closeBlackboard,
    resetSession,
    shareBlackboard,
    updateBlackboard,
  };
}
