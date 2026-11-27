import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  GROUP_BLACKBOARD_STATUSES,
  type ActiveWorkStream,
  type BlackboardActivityEntry,
  type BlackboardPatch,
  type ConfirmedConstraint,
  type GroupBlackboard,
  type GroupBlackboardManualUpdate,
  type GroupBlackboardStatus,
  type OpenQuestionOrGuess,
  type PendingFinalizationItem,
  type PendingFinalizationQueue,
  type TaskArtifactRef,
  type TaskTodoItem,
} from '../../../shared/groupTaskOrchestration.js';
import { botGroupBlackboardPath, botGroupTasksPath } from '../botGroupWorkDir.js';

const MAX_ACTIVITY_ENTRIES = 30;
const VALID_STATUSES = new Set<string>(GROUP_BLACKBOARD_STATUSES);

export interface BlackboardScopeOptions {
  ownerRoot?: string | null;
  legacyProjectDir?: string | null;
}

function makeItemId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function formatGuessText(text: string): string {
  const trimmed = text.trim();
  return trimmed.startsWith('[GUESS] ') ? trimmed : `[GUESS] ${trimmed}`;
}

function emptyFinalizationQueue(): PendingFinalizationQueue {
  return { moCi: [], moDoc: [], moGit: [] };
}

function normalizePendingItems(items: unknown, fallbackBotId?: string | null): PendingFinalizationItem[] {
  if (typeof items === 'string' && items.trim()) {
    return [
      {
        id: makeItemId('fin'),
        requestedByBotId: fallbackBotId ?? null,
        note: items.trim(),
        requestedAt: new Date().toISOString(),
      },
    ];
  }
  if (!Array.isArray(items)) return [];
  const out: PendingFinalizationItem[] = [];
  for (const item of items) {
    if (typeof item === 'string' && item.trim()) {
      out.push({
        id: makeItemId('fin'),
        requestedByBotId: fallbackBotId ?? null,
        note: item.trim(),
        requestedAt: new Date().toISOString(),
      });
    } else if (item && typeof item === 'object' && typeof (item as Record<string, unknown>).note === 'string') {
      const rec = item as Record<string, unknown>;
      const note = String(rec.note).trim();
      if (note) {
        out.push({
          id: typeof rec.id === 'string' && rec.id ? rec.id : makeItemId('fin'),
          requestedByBotId:
            typeof rec.requestedByBotId === 'string' ? rec.requestedByBotId : (fallbackBotId ?? null),
          note,
          requestedAt:
            typeof rec.requestedAt === 'string' && rec.requestedAt ? rec.requestedAt : new Date().toISOString(),
        });
      }
    }
  }
  return out;
}

function mergePendingItems(target: PendingFinalizationItem[], extra: PendingFinalizationItem[]): void {
  for (const item of extra) {
    if (!target.some((existing) => existing.id === item.id || existing.note === item.note)) {
      target.push(item);
    }
  }
}

function normalizeQueue(raw: unknown): PendingFinalizationQueue {
  if (!raw || typeof raw !== 'object') return emptyFinalizationQueue();
  const obj = raw as Record<string, unknown>;
  return {
    moCi: normalizePendingItems(obj.moCi),
    moDoc: normalizePendingItems(obj.moDoc),
    moGit: normalizePendingItems(obj.moGit),
  };
}

function normalizeBoard(raw: Record<string, unknown>, groupId: string): GroupBlackboard {
  const now = new Date().toISOString();
  const statusRaw = typeof raw.status === 'string' ? raw.status : 'idle';
  let status: GroupBlackboardStatus = VALID_STATUSES.has(statusRaw)
    ? (statusRaw as GroupBlackboardStatus)
    : statusRaw === 'clarifying' || statusRaw === 'ready_for_dev' || statusRaw === 'in_review'
      ? 'in_progress'
      : 'idle';
  const threadEpochsRaw = raw.threadEpochs;
  const threadEpochs: Record<string, number> = {};
  if (threadEpochsRaw && typeof threadEpochsRaw === 'object' && !Array.isArray(threadEpochsRaw)) {
    for (const [k, v] of Object.entries(threadEpochsRaw as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
        threadEpochs[k] = Math.floor(v);
      }
    }
  }
  const legacyRelay = Array.isArray(raw.relayLog) ? raw.relayLog : [];
  const rawActivity = Array.isArray(raw.recentActivity) ? raw.recentActivity : legacyRelay;
  const recentActivity: BlackboardActivityEntry[] = rawActivity
    .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>).summary === 'string')
    .map((entry) => ({
      at: typeof entry.at === 'string' && entry.at ? entry.at : now,
      actorBotId:
        typeof entry.actorBotId === 'string'
          ? entry.actorBotId
          : typeof entry.fromBotId === 'string'
            ? entry.fromBotId
            : null,
      summary: String(entry.summary).trim(),
    }))
    .filter((entry) => entry.summary.length > 0)
    .slice(-MAX_ACTIVITY_ENTRIES);

  const pendingFinalization = normalizeQueue(raw.pendingFinalization);
  const activeStreams: ActiveWorkStream[] = [];
  if (Array.isArray(raw.activeStreams)) {
    for (const item of raw.activeStreams) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const title = typeof rec.title === 'string' ? rec.title.trim() : '';
      if (!title) continue;
      const rawStreamStatus = typeof rec.status === 'string' ? rec.status : 'doing';
      const streamStatus: ActiveWorkStream['status'] =
        rawStreamStatus === 'done' || rawStreamStatus === 'completed'
          ? 'done'
          : rawStreamStatus === 'blocked'
            ? 'blocked'
            : 'doing';
      const assigneeBotId =
        typeof rec.assigneeBotId === 'string' && rec.assigneeBotId.trim()
          ? rec.assigneeBotId.trim()
          : typeof rec.owner === 'string' && rec.owner.trim()
            ? rec.owner.trim()
            : null;
      const files = Array.isArray(rec.files)
        ? rec.files.filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
        : undefined;
      const streamUpdatedAt = typeof rec.updatedAt === 'string' && rec.updatedAt ? rec.updatedAt : now;
      activeStreams.push({
        id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : makeItemId('stream'),
        title,
        status: streamStatus,
        assigneeBotId,
        ...(files && files.length > 0 ? { files } : {}),
        updatedAt: streamUpdatedAt,
      });
      if (streamStatus !== 'done') {
        mergePendingItems(pendingFinalization.moCi, normalizePendingItems(rec.requestMoCi, assigneeBotId));
        mergePendingItems(pendingFinalization.moDoc, normalizePendingItems(rec.requestMoDoc, assigneeBotId));
        mergePendingItems(pendingFinalization.moGit, normalizePendingItems(rec.requestMoGit, assigneeBotId));
      }
    }
  }

  const todos = Array.isArray(raw.todos) ? (raw.todos as TaskTodoItem[]) : [];
  const hasPendingBatch =
    pendingFinalization.moCi.length > 0 ||
    pendingFinalization.moDoc.length > 0 ||
    pendingFinalization.moGit.length > 0;
  const hasOpenTodo = todos.some((t) => !t.done);
  // Reconcile top-level status when companions hand-edit activeStreams without updating root status.
  if (
    status === 'in_progress' &&
    activeStreams.length > 0 &&
    activeStreams.every((s) => s.status === 'done') &&
    !hasPendingBatch &&
    !hasOpenTodo
  ) {
    status = 'done';
  }

  let latestUpdatedAt = typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : '';
  for (const s of activeStreams) {
    if (s.updatedAt > latestUpdatedAt) latestUpdatedAt = s.updatedAt;
  }
  for (const entry of recentActivity) {
    if (entry.at > latestUpdatedAt) latestUpdatedAt = entry.at;
  }

  return {
    version: 2,
    groupId: typeof raw.groupId === 'string' && raw.groupId.trim() ? raw.groupId.trim() : groupId,
    title: typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : '群共享黑板',
    goal: typeof raw.goal === 'string' ? raw.goal.trim() : '',
    status,
    sessionEpoch:
      typeof raw.sessionEpoch === 'number' && Number.isFinite(raw.sessionEpoch) && raw.sessionEpoch >= 0
        ? Math.floor(raw.sessionEpoch)
        : 0,
    threadEpochs,
    activeStreams,
    pendingFinalization,
    confirmedConstraints: Array.isArray(raw.confirmedConstraints)
      ? (raw.confirmedConstraints as ConfirmedConstraint[])
      : [],
    openQuestionsAndGuesses: Array.isArray(raw.openQuestionsAndGuesses)
      ? (raw.openQuestionsAndGuesses as OpenQuestionOrGuess[])
      : [],
    todos,
    artifacts: Array.isArray(raw.artifacts) ? (raw.artifacts as TaskArtifactRef[]) : [],
    recentActivity,
    summary: typeof raw.summary === 'string' ? raw.summary : null,
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : now,
    updatedAt: latestUpdatedAt || now,
  };
}

function createEmptyBoard(groupId: string, seed?: { title?: string; goal?: string }): GroupBlackboard {
  const now = new Date().toISOString();
  return {
    version: 2,
    groupId,
    title: seed?.title?.trim() || '群共享黑板',
    goal: seed?.goal?.trim() || '',
    status: seed?.goal?.trim() ? 'in_progress' : 'idle',
    sessionEpoch: 0,
    threadEpochs: {},
    activeStreams: [],
    pendingFinalization: emptyFinalizationQueue(),
    confirmedConstraints: [],
    openQuestionsAndGuesses: [],
    todos: [],
    artifacts: [],
    recentActivity: [],
    summary: null,
    createdAt: now,
    updatedAt: now,
  };
}

export class GroupBlackboardStore {
  private readonly mutationQueues = new Map<string, Promise<unknown>>();
  private ownerRootResolver: (() => string | null | undefined) | null = null;

  setOwnerRootResolver(resolver: (() => string | null | undefined) | null): void {
    this.ownerRootResolver = resolver;
  }

  private resolveOwnerRoot(explicit?: string | null): string {
    return explicit?.trim() || this.ownerRootResolver?.()?.trim() || '';
  }

  resolveFilePath(groupId: string, options?: BlackboardScopeOptions): string {
    const ownerRoot = this.resolveOwnerRoot(options?.ownerRoot);
    const gid = groupId.trim();
    if (!ownerRoot || !gid) {
      throw new Error('ownerRoot and groupId are required for GroupBlackboardStore');
    }
    return botGroupBlackboardPath(ownerRoot, gid);
  }

  async readFileStamp(groupId: string, options?: BlackboardScopeOptions): Promise<string | null> {
    const gid = groupId.trim();
    const ownerRoot = this.resolveOwnerRoot(options?.ownerRoot);
    if (!gid || !ownerRoot) return null;
    try {
      const stat = await fs.stat(botGroupBlackboardPath(ownerRoot, gid));
      return `${stat.mtimeMs}:${stat.size}`;
    } catch {
      return null;
    }
  }

  private enqueueMutation<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.mutationQueues.get(filePath) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(fn);
    this.mutationQueues.set(filePath, next);
    void next.finally(() => {
      if (this.mutationQueues.get(filePath) === next) {
        this.mutationQueues.delete(filePath);
      }
    });
    return next;
  }

  private async writeAtomic(filePath: string, board: GroupBlackboard): Promise<void> {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      await fs.writeFile(tmp, `${JSON.stringify(board, null, 2)}\n`, 'utf8');
      await fs.rename(tmp, filePath);
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
    }
  }

  private async readUnlocked(filePath: string, groupId: string): Promise<GroupBlackboard | null> {
    let raw: string;
    try {
      raw = await fs.readFile(filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
      return normalizeBoard(parsed as Record<string, unknown>, groupId);
    } catch {
      return null;
    }
  }

  /**
   * One-time seamless migration from legacy `tasks/*.json` into single `blackboard.json`.
   */
  private async migrateLegacyTasksUnlocked(
    targetFilePath: string,
    ownerRoot: string,
    groupId: string,
    legacyProjectDir?: string | null,
  ): Promise<GroupBlackboard | null> {
    const candidateDirs = [botGroupTasksPath(ownerRoot, groupId)];
    if (legacyProjectDir?.trim()) {
      candidateDirs.push(path.join(legacyProjectDir.trim(), '.cindy', 'tasks'));
    }

    const legacyBoards: Array<Record<string, unknown>> = [];
    for (const dir of candidateDirs) {
      const entries = await fs.readdir(dir).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return [] as string[];
        throw err;
      });
      for (const name of entries) {
        if (!name.endsWith('.json')) continue;
        try {
          const raw = await fs.readFile(path.join(dir, name), 'utf8');
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          if (parsed && typeof parsed === 'object' && parsed.groupId === groupId) {
            legacyBoards.push(parsed);
          }
        } catch {
          // Ignore malformed legacy files
        }
      }
    }

    if (legacyBoards.length === 0) return null;

    legacyBoards.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
    const merged = createEmptyBoard(groupId);
    const seenConstraints = new Set<string>();
    const seenArtifacts = new Set<string>();
    const seenTodos = new Set<string>();

    for (const lb of legacyBoards) {
      if (lb.status === 'archived') continue;
      if (!merged.goal && typeof lb.goal === 'string' && lb.goal.trim() && lb.status !== 'done') {
        merged.goal = lb.goal.trim();
        merged.status = 'in_progress';
      }
      if (typeof lb.title === 'string' && lb.title.trim() && lb.status !== 'done') {
        merged.activeStreams.push({
          id: typeof lb.threadRootId === 'string' ? lb.threadRootId : makeItemId('stream'),
          title: lb.title.trim(),
          status: lb.status === 'blocked' ? 'blocked' : 'doing',
          assigneeBotId: typeof lb.activeAssigneeBotId === 'string' ? lb.activeAssigneeBotId : null,
          updatedAt: typeof lb.updatedAt === 'string' ? lb.updatedAt : merged.updatedAt,
        });
      }
      if (Array.isArray(lb.confirmedConstraints)) {
        for (const c of lb.confirmedConstraints as ConfirmedConstraint[]) {
          if (c?.text && !seenConstraints.has(c.text.trim())) {
            seenConstraints.add(c.text.trim());
            merged.confirmedConstraints.push(c);
          }
        }
      }
      if (Array.isArray(lb.todos)) {
        for (const t of lb.todos as TaskTodoItem[]) {
          if (t?.text && !t.done && !seenTodos.has(t.text.trim())) {
            seenTodos.add(t.text.trim());
            merged.todos.push(t);
          }
        }
      }
      if (Array.isArray(lb.artifacts)) {
        for (const a of lb.artifacts as TaskArtifactRef[]) {
          if (a?.path && !seenArtifacts.has(a.path)) {
            seenArtifacts.add(a.path);
            merged.artifacts.push(a);
          }
        }
      }
    }

    await this.writeAtomic(targetFilePath, merged);
    return merged;
  }

  async read(groupId: string, options?: BlackboardScopeOptions): Promise<GroupBlackboard | null> {
    const gid = groupId.trim();
    const ownerRoot = this.resolveOwnerRoot(options?.ownerRoot);
    if (!gid || !ownerRoot) return null;
    const filePath = botGroupBlackboardPath(ownerRoot, gid);
    const existing = await this.readUnlocked(filePath, gid);
    if (existing) return existing;
    return this.enqueueMutation(filePath, async () => {
      const recheck = await this.readUnlocked(filePath, gid);
      if (recheck) return recheck;
      return this.migrateLegacyTasksUnlocked(filePath, ownerRoot, gid, options?.legacyProjectDir);
    });
  }

  async getOrCreate(
    groupId: string,
    seed?: { title?: string; goal?: string },
    options?: BlackboardScopeOptions,
  ): Promise<GroupBlackboard> {
    const gid = groupId.trim();
    const ownerRoot = this.resolveOwnerRoot(options?.ownerRoot);
    if (!gid || !ownerRoot) {
      throw new Error('ownerRoot and groupId are required for GroupBlackboardStore.getOrCreate');
    }
    const filePath = botGroupBlackboardPath(ownerRoot, gid);
    return this.enqueueMutation(filePath, async () => {
      const existing =
        (await this.readUnlocked(filePath, gid)) ??
        (await this.migrateLegacyTasksUnlocked(filePath, ownerRoot, gid, options?.legacyProjectDir));
      if (existing) return existing;
      const created = createEmptyBoard(gid, seed);
      await this.writeAtomic(filePath, created);
      return created;
    });
  }

  async applyPatches(
    groupId: string,
    patches: BlackboardPatch[],
    actorBotId?: string | null,
    options?: BlackboardScopeOptions,
  ): Promise<GroupBlackboard | null> {
    if (patches.length === 0) return this.read(groupId, options);
    const gid = groupId.trim();
    const ownerRoot = this.resolveOwnerRoot(options?.ownerRoot);
    if (!gid || !ownerRoot) return null;
    const filePath = botGroupBlackboardPath(ownerRoot, gid);

    return this.enqueueMutation(filePath, async () => {
      const board =
        (await this.readUnlocked(filePath, gid)) ??
        (await this.migrateLegacyTasksUnlocked(filePath, ownerRoot, gid, options?.legacyProjectDir)) ??
        createEmptyBoard(gid);

      const now = new Date().toISOString();
      const next: GroupBlackboard = {
        ...board,
        activeStreams: [...board.activeStreams],
        pendingFinalization: {
          moCi: [...board.pendingFinalization.moCi],
          moDoc: [...board.pendingFinalization.moDoc],
          moGit: [...board.pendingFinalization.moGit],
        },
        confirmedConstraints: [...board.confirmedConstraints],
        openQuestionsAndGuesses: [...board.openQuestionsAndGuesses],
        todos: [...board.todos],
        artifacts: [...board.artifacts],
        recentActivity: [...board.recentActivity],
      };

      const pushPending = (
        list: PendingFinalizationItem[],
        raw: string | { id?: string; note: string } | undefined,
      ) => {
        if (!raw) return;
        const note = (typeof raw === 'string' ? raw : raw.note ?? '').trim();
        if (!note) return;
        const id = typeof raw === 'object' && raw.id ? raw.id : makeItemId('fin');
        if (!list.some((item) => item.id === id || item.note === note)) {
          list.push({ id, requestedByBotId: actorBotId ?? null, note, requestedAt: now });
        }
      };

      for (const patch of patches) {
        if (typeof patch.title === 'string' && patch.title.trim()) {
          next.title = patch.title.trim();
        }
        const nextGoal =
          typeof patch.goal === 'string' && patch.goal.trim()
            ? patch.goal.trim()
            : typeof patch.goalRefinement === 'string' && patch.goalRefinement.trim()
              ? patch.goalRefinement.trim()
              : '';
        if (nextGoal) next.goal = nextGoal;
        if (typeof patch.summary === 'string') {
          next.summary = patch.summary.trim() || null;
        }
        if (typeof patch.status === 'string' && VALID_STATUSES.has(patch.status)) {
          next.status = patch.status;
        }

        if (Array.isArray(patch.upsertStreams)) {
          for (const rawStream of patch.upsertStreams) {
            const title = rawStream?.title?.trim();
            if (!title) continue;
            const status =
              rawStream.status === 'blocked' || rawStream.status === 'done'
                ? rawStream.status
                : 'doing';
            const idx = next.activeStreams.findIndex(
              (s) => (rawStream.id && s.id === rawStream.id) || s.title === title,
            );
            const entry: ActiveWorkStream = {
              id: rawStream.id || (idx >= 0 ? next.activeStreams[idx]!.id : makeItemId('stream')),
              title,
              status,
              assigneeBotId:
                rawStream.assigneeBotId !== undefined
                  ? rawStream.assigneeBotId
                  : idx >= 0
                    ? next.activeStreams[idx]!.assigneeBotId
                    : (actorBotId ?? null),
              ...(Array.isArray(rawStream.files) ? { files: rawStream.files } : {}),
              updatedAt: now,
            };
            if (idx >= 0) next.activeStreams[idx] = entry;
            else next.activeStreams.push(entry);
          }
        }
        if (Array.isArray(patch.removeStreamIds) && patch.removeStreamIds.length > 0) {
          const removeSet = new Set(patch.removeStreamIds);
          next.activeStreams = next.activeStreams.filter((s) => !removeSet.has(s.id));
        }

        if (patch.clearMoCi) next.pendingFinalization.moCi = [];
        pushPending(next.pendingFinalization.moCi, patch.requestMoCi);
        if (patch.clearMoDoc) next.pendingFinalization.moDoc = [];
        pushPending(next.pendingFinalization.moDoc, patch.requestMoDoc);
        if (patch.clearMoGit) next.pendingFinalization.moGit = [];
        pushPending(next.pendingFinalization.moGit, patch.requestMoGit);

        const constraintItems = [
          ...(Array.isArray(patch.addConstraints) ? patch.addConstraints : []),
          ...(Array.isArray(patch.confirmedConstraints) ? patch.confirmedConstraints : []),
        ];
        for (const rawItem of constraintItems) {
          const text = (typeof rawItem === 'string' ? rawItem : rawItem?.text ?? '').trim();
          if (!text) continue;
          const id = typeof rawItem === 'object' && rawItem?.id ? rawItem.id : makeItemId('c');
          if (!next.confirmedConstraints.some((c) => c.id === id || c.text.trim() === text)) {
            next.confirmedConstraints.push({
              id,
              text,
              sourceBotId: actorBotId ?? null,
              confirmedAt: now,
            });
          }
        }

        const questionItems = [
          ...(Array.isArray(patch.addQuestions) ? patch.addQuestions : []),
          ...(Array.isArray(patch.openItems) ? patch.openItems : []),
          ...(Array.isArray(patch.upsertOpenItems) ? patch.upsertOpenItems : []),
        ];
        for (const rawItem of questionItems) {
          const rawText = (typeof rawItem === 'string' ? rawItem : rawItem?.text ?? '').trim();
          if (!rawText) continue;
          const kind: 'question' | 'guess' =
            typeof rawItem === 'object' && rawItem?.kind === 'guess' ? 'guess' : 'question';
          const text = kind === 'guess' ? formatGuessText(rawText) : rawText;
          const id = typeof rawItem === 'object' && rawItem?.id ? rawItem.id : makeItemId('q');
          if (!next.openQuestionsAndGuesses.some((q) => q.id === id || q.text.trim() === text)) {
            next.openQuestionsAndGuesses.push({
              id,
              kind,
              text,
              authorBotId: actorBotId ?? null,
              resolved: false,
              createdAt: now,
              resolvedAt: null,
            });
          }
        }

        if (Array.isArray(patch.resolveQuestionIds) && patch.resolveQuestionIds.length > 0) {
          const idSet = new Set(patch.resolveQuestionIds);
          next.openQuestionsAndGuesses = next.openQuestionsAndGuesses.map((q) =>
            idSet.has(q.id) ? { ...q, resolved: true, resolvedAt: q.resolvedAt ?? now } : q,
          );
        }
        if (Array.isArray(patch.resolveQuestionTexts) && patch.resolveQuestionTexts.length > 0) {
          const textSet = new Set(patch.resolveQuestionTexts.map((t) => t.trim().toLowerCase()));
          next.openQuestionsAndGuesses = next.openQuestionsAndGuesses.map((q) => {
            const plain = q.text.replace(/^\[GUESS\]\s*/i, '').trim().toLowerCase();
            if (textSet.has(q.text.trim().toLowerCase()) || textSet.has(plain)) {
              return { ...q, resolved: true, resolvedAt: q.resolvedAt ?? now };
            }
            return q;
          });
        }

        const todoItems = [
          ...(Array.isArray(patch.upsertTodos) ? patch.upsertTodos : []),
          ...(Array.isArray(patch.todos) ? patch.todos : []),
        ];
        for (const rawTodo of todoItems) {
          const text = rawTodo?.text?.trim();
          if (!text) continue;
          const existingIdx = next.todos.findIndex(
            (t) => (rawTodo.id && t.id === rawTodo.id) || t.text.trim() === text,
          );
          if (existingIdx >= 0) {
            const current = next.todos[existingIdx]!;
            next.todos[existingIdx] = {
              ...current,
              text,
              done: typeof rawTodo.done === 'boolean' ? rawTodo.done : current.done,
              assigneeBotId:
                rawTodo.assigneeBotId !== undefined ? rawTodo.assigneeBotId : current.assigneeBotId,
            };
          } else {
            next.todos.push({
              id: rawTodo.id || makeItemId('todo'),
              text,
              done: Boolean(rawTodo.done),
              assigneeBotId: rawTodo.assigneeBotId ?? null,
            });
          }
        }

        const artifactItems = [
          ...(Array.isArray(patch.addArtifacts) ? patch.addArtifacts : []),
          ...(Array.isArray(patch.artifacts) ? patch.artifacts : []),
        ];
        for (const rawArt of artifactItems) {
          const artPath = (typeof rawArt === 'string' ? rawArt : rawArt?.path ?? '').trim();
          if (!artPath) continue;
          const label = typeof rawArt === 'object' ? rawArt.label : undefined;
          const kind = typeof rawArt === 'object' ? rawArt.kind : undefined;
          const existingIdx = next.artifacts.findIndex((a) => a.path === artPath);
          const entry: TaskArtifactRef = {
            path: artPath,
            ...(label ? { label } : {}),
            ...(kind ? { kind } : {}),
            addedByBotId: actorBotId ?? null,
            addedAt: now,
          };
          if (existingIdx >= 0) next.artifacts[existingIdx] = { ...next.artifacts[existingIdx]!, ...entry };
          else next.artifacts.push(entry);
        }

        const note = (patch.activityNote ?? patch.relayNote ?? patch.relaySummary ?? '').trim();
        if (note) {
          next.recentActivity.push({
            at: now,
            actorBotId: actorBotId ?? null,
            summary: note,
          });
        }
      }

      if (next.recentActivity.length > MAX_ACTIVITY_ENTRIES) {
        next.recentActivity = next.recentActivity.slice(-MAX_ACTIVITY_ENTRIES);
      }
      next.updatedAt = now;
      await this.writeAtomic(filePath, next);
      return next;
    });
  }

  async updateManual(
    groupId: string,
    patch: GroupBlackboardManualUpdate,
    options?: BlackboardScopeOptions,
  ): Promise<GroupBlackboard> {
    const filePath = this.resolveFilePath(groupId, options);
    const gid = groupId.trim();
    const ownerRoot = this.resolveOwnerRoot(options?.ownerRoot);
    return this.enqueueMutation(filePath, async () => {
      const board =
        (await this.readUnlocked(filePath, gid)) ??
        (await this.migrateLegacyTasksUnlocked(filePath, ownerRoot, gid, options?.legacyProjectDir)) ??
        createEmptyBoard(gid);
      const now = new Date().toISOString();
      const next: GroupBlackboard = {
        ...board,
        ...(typeof patch.title === 'string' && patch.title.trim() ? { title: patch.title.trim() } : {}),
        ...(typeof patch.goal === 'string' ? { goal: patch.goal.trim() } : {}),
        ...(patch.status && VALID_STATUSES.has(patch.status) ? { status: patch.status } : {}),
        ...(Array.isArray(patch.activeStreams) ? { activeStreams: patch.activeStreams } : {}),
        ...(patch.pendingFinalization ? { pendingFinalization: normalizeQueue(patch.pendingFinalization) } : {}),
        ...(Array.isArray(patch.confirmedConstraints)
          ? { confirmedConstraints: patch.confirmedConstraints }
          : {}),
        ...(Array.isArray(patch.openQuestionsAndGuesses)
          ? { openQuestionsAndGuesses: patch.openQuestionsAndGuesses }
          : {}),
        ...(Array.isArray(patch.todos) ? { todos: patch.todos } : {}),
        ...(Array.isArray(patch.artifacts) ? { artifacts: patch.artifacts } : {}),
        ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
        updatedAt: now,
      };
      await this.writeAtomic(filePath, next);
      return next;
    });
  }

  async bumpEpoch(
    groupId: string,
    options?: BlackboardScopeOptions & { threadRootId?: string | null; goal?: string | null },
  ): Promise<{ board: GroupBlackboard; epoch: number }> {
    const filePath = this.resolveFilePath(groupId, options);
    const gid = groupId.trim();
    const ownerRoot = this.resolveOwnerRoot(options?.ownerRoot);
    return this.enqueueMutation(filePath, async () => {
      const board =
        (await this.readUnlocked(filePath, gid)) ??
        (await this.migrateLegacyTasksUnlocked(filePath, ownerRoot, gid, options?.legacyProjectDir)) ??
        createEmptyBoard(gid);
      const now = new Date().toISOString();
      const tid = options?.threadRootId?.trim() || '';
      const nextGoal = options?.goal?.trim() || '';
      let epoch: number;
      const nextThreadEpochs = { ...board.threadEpochs };
      let nextSessionEpoch = board.sessionEpoch;
      if (tid) {
        epoch = (nextThreadEpochs[tid] ?? 0) + 1;
        nextThreadEpochs[tid] = epoch;
      } else {
        epoch = board.sessionEpoch + 1;
        nextSessionEpoch = epoch;
      }
      // Keep unfinished streams on main reset, prune completed ones so the board stays fresh.
      const nextStreams = tid
        ? board.activeStreams
        : board.activeStreams.filter((s) => s.status !== 'done');
      const next: GroupBlackboard = {
        ...board,
        ...(nextGoal && !tid ? { goal: nextGoal, status: 'in_progress' as const } : {}),
        sessionEpoch: nextSessionEpoch,
        threadEpochs: nextThreadEpochs,
        activeStreams: nextStreams,
        updatedAt: now,
      };
      await this.writeAtomic(filePath, next);
      return { board: next, epoch };
    });
  }

  formatMarkdownSummary(board: GroupBlackboard): string {
    const lines: string[] = [
      `### 📋 ${board.title}（Epoch #${board.sessionEpoch} · \`${board.status}\`）`,
    ];
    if (board.goal) {
      lines.push(`**当前目标**：${board.goal}`);
    }
    if (board.activeStreams.length > 0) {
      lines.push('', '**并行推进中**：');
      for (const s of board.activeStreams) {
        lines.push(`- [${s.status}] ${s.title}${s.assigneeBotId ? ` (${s.assigneeBotId})` : ''}`);
      }
    }
    const { moCi, moDoc, moGit } = board.pendingFinalization;
    if (moCi.length > 0 || moDoc.length > 0 || moGit.length > 0) {
      lines.push('', '**待尾置合并执行队列**：');
      if (moCi.length > 0) lines.push(`- MoCI 待合并编译 (${moCi.length})：${moCi.map((i) => i.note).join('；')}`);
      if (moDoc.length > 0) lines.push(`- moDoc 待同步文档 (${moDoc.length})：${moDoc.map((i) => i.note).join('；')}`);
      if (moGit.length > 0) lines.push(`- MoGit 待统一提交 (${moGit.length})：${moGit.map((i) => i.note).join('；')}`);
    }
    if (board.confirmedConstraints.length > 0) {
      lines.push('', '**群共识约束**：');
      for (const c of board.confirmedConstraints) {
        lines.push(`- ${c.text}`);
      }
    }
    if (board.todos.length > 0) {
      lines.push('', '**待办清单**：');
      for (const t of board.todos) {
        lines.push(`- [${t.done ? 'x' : ' '}] ${t.text}`);
      }
    }
    if (board.artifacts.length > 0) {
      lines.push('', '**相关产物**：');
      for (const a of board.artifacts) {
        lines.push(`- \`${a.path}\`${a.label ? ` (${a.label})` : ''}`);
      }
    }
    return lines.join('\n');
  }
}

export const groupTaskBlackboardStore = new GroupBlackboardStore();
