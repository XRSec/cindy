import type { BackgroundTaskSnapshot } from '@cindy/maker-core';
import {
  snapshotSessionBackgroundTasks,
  type SessionBackgroundTasks,
  type SessionBackgroundTasksSource,
} from '../../../desktop/src/main/maker-ipc/sessionBackgroundTasksSnapshot.js';
import type { HostIpcBinding, HostIpcResultFields, ResultFields } from './index.js';

export interface MakerSessionBackgroundTasksDeps {
  /** The Host's live session, if this Host is running it; undefined before the owner runtime starts. */
  readonly getLiveSession: (sessionId: string) => SessionBackgroundTasksSource | undefined;
}

/**
 * Locked v1 Host IPC task item shape (`maker:session-background-tasks:list` in
 * `packages/maker-shared/src/hostIpcEntries/makerSessionBackgroundTasks.ts`).
 * Desktop-only fields on `BackgroundTaskSnapshot` (e.g. Antigravity live progress)
 * are stripped at the Host boundary so the locked v1 contract never drifts.
 */
type HostBackgroundTaskSnapshot = Pick<
  BackgroundTaskSnapshot,
  'backgroundCommandKind' | 'outputFile' | 'taskId' | 'taskType' | 'title' | 'toolUseId'
> & {
  provider?: 'claude-code' | 'pi';
};

interface HostSessionBackgroundTasks {
  tasks: HostBackgroundTaskSnapshot[];
  pendingContinuations: SessionBackgroundTasks['pendingContinuations'];
}

function toHostBackgroundTaskSnapshot(task: BackgroundTaskSnapshot): HostBackgroundTaskSnapshot {
  return {
    taskId: task.taskId,
    ...(task.taskType !== undefined ? { taskType: task.taskType } : {}),
    ...(task.backgroundCommandKind !== undefined
      ? { backgroundCommandKind: task.backgroundCommandKind }
      : {}),
    ...(task.toolUseId !== undefined ? { toolUseId: task.toolUseId } : {}),
    ...(task.title !== undefined ? { title: task.title } : {}),
    ...(task.provider === 'claude-code' || task.provider === 'pi'
      ? { provider: task.provider }
      : {}),
    ...(task.outputFile !== undefined ? { outputFile: task.outputFile } : {}),
  };
}

function toHostSessionBackgroundTasks(snapshot: SessionBackgroundTasks): HostSessionBackgroundTasks {
  return {
    tasks: snapshot.tasks.map(toHostBackgroundTaskSnapshot),
    pendingContinuations: snapshot.pendingContinuations,
  };
}

/**
 * Result objects of this family, keyed by the types the handler returns: a
 * field added, removed or made optional in maker-core fails type checking here,
 * and the route test compares the tables with the registry schema.
 */
export const MAKER_SESSION_BACKGROUND_TASKS_RESULT_FIELDS = {
  'maker:session-background-tasks:list': {
    result: { pendingContinuations: 'required', tasks: 'required' } satisfies ResultFields<HostSessionBackgroundTasks>,
    'result.tasks[]': {
      backgroundCommandKind: 'optional',
      outputFile: 'optional',
      provider: 'optional',
      taskId: 'required',
      taskType: 'optional',
      title: 'optional',
      toolUseId: 'optional',
    } satisfies ResultFields<HostBackgroundTaskSnapshot>,
  },
} as const satisfies HostIpcResultFields;

/** Registry family `maker-session-background-tasks`. */
export function makerSessionBackgroundTasksIpcBindings(deps: MakerSessionBackgroundTasksDeps): Record<string, HostIpcBinding> {
  return {
    'maker:session-background-tasks:list': ([sessionId]) =>
      toHostSessionBackgroundTasks(snapshotSessionBackgroundTasks(deps.getLiveSession(sessionId as string))),
  };
}
