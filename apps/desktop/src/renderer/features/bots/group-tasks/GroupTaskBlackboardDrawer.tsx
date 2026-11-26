import { Check, HelpCircle, Layers, RotateCcw, Share2, ShieldAlert, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type {
  GroupBlackboard,
  GroupBlackboardManualUpdate,
  GroupBlackboardStatus,
} from '@cindy/maker-shared/groupTaskOrchestration';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { cn } from '@/lib/utils';

export interface GroupTaskBlackboardDrawerProps {
  open: boolean;
  blackboard: GroupBlackboard | null;
  busy?: boolean;
  onClose: () => void;
  onResetSession: () => void;
  onShareToChat: () => void;
  onUpdateBlackboard?: (patch: GroupBlackboardManualUpdate) => void;
}

const STATUS_I18N_KEY: Record<GroupBlackboardStatus, string> = {
  idle: 'bots.groupTasks.blackboard.empty',
  in_progress: 'bots.groupTasks.status.in_progress',
  blocked: 'bots.groupTasks.status.blocked',
  done: 'bots.groupTasks.status.done',
};

/**
 * Collapsible group-wide shared blackboard panel rendered below the group header.
 * Displays active async workstreams, trailing batch coalescing queues (MoCI / moDoc / MoGit),
 * group-wide constraints, todos, artifacts, and recent activity.
 */
export function GroupTaskBlackboardDrawer({
  open,
  blackboard,
  busy = false,
  onClose,
  onResetSession,
  onShareToChat,
  onUpdateBlackboard,
}: GroupTaskBlackboardDrawerProps) {
  const { t } = useTranslation();

  if (!blackboard) {
    return null;
  }

  const toggleTodo = (todoId: string) => {
    if (!onUpdateBlackboard) return;
    const nextTodos = blackboard.todos.map((todo) =>
      todo.id === todoId ? { ...todo, done: !todo.done } : todo,
    );
    onUpdateBlackboard({ todos: nextTodos });
  };

  const resolveItem = (itemId: string) => {
    if (!onUpdateBlackboard) return;
    const now = new Date().toISOString();
    const nextItems = blackboard.openQuestionsAndGuesses.map((item) =>
      item.id === itemId ? { ...item, resolved: true, resolvedAt: now } : item,
    );
    onUpdateBlackboard({ openQuestionsAndGuesses: nextItems });
  };

  const clearPendingSlot = (slot: 'moCi' | 'moDoc' | 'moGit') => {
    if (!onUpdateBlackboard) return;
    onUpdateBlackboard({
      pendingFinalization: {
        ...blackboard.pendingFinalization,
        [slot]: [],
      },
    });
  };

  const { moCi, moDoc, moGit } = blackboard.pendingFinalization;
  const hasPendingBatch = moCi.length > 0 || moDoc.length > 0 || moGit.length > 0;

  return (
    <Collapse open={open}>
      <div className="border-b border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-2.5">
        <section
          data-testid="group-task-blackboard-drawer"
          aria-label={t('bots.groupTasks.blackboard.title')}
          className="mx-auto flex max-h-[300px] w-full max-w-[var(--cindy-message-width)] flex-col gap-3 overflow-y-auto text-12 text-[var(--text-primary)]"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-default)] pb-2">
            <div className="flex min-w-0 items-center gap-2">
              <Layers size={14} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
              <span className="truncate text-13 font-medium text-[var(--text-primary)]">
                {blackboard.title || t('bots.groupTasks.blackboard.title')}
              </span>
              <span className="rounded-full bg-[var(--surface-chip)] px-2 py-0.5 text-11 font-medium text-[var(--text-secondary)]">
                {t(STATUS_I18N_KEY[blackboard.status])}
              </span>
              <span className="text-11 tabular-nums text-[var(--text-tertiary)]">
                Epoch #{blackboard.sessionEpoch}
              </span>
            </div>

            <div className="flex items-center gap-1">
              <Button
                type="button"
                variant="secondary"
                size="xs"
                compact
                disabled={busy}
                onClick={onShareToChat}
                className="gap-1"
              >
                <Share2 size={11} aria-hidden />
                <span>{t('bots.groupTasks.blackboard.share')}</span>
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                compact
                disabled={busy}
                onClick={onResetSession}
                className="gap-1"
              >
                <RotateCcw size={11} aria-hidden />
                <span>{t('bots.groupTasks.blackboard.reset')}</span>
              </Button>
              <button
                type="button"
                aria-label={t('bots.groupTasks.blackboard.close')}
                onClick={onClose}
                className="flex h-6 w-6 items-center justify-center rounded-full text-[var(--text-tertiary)] outline-none transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                <X size={13} />
              </button>
            </div>
          </div>

          {(blackboard.activeStreams.length > 0 || hasPendingBatch) && (
            <div className="grid gap-2 sm:grid-cols-2">
              {blackboard.activeStreams.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <span className="text-11 font-medium text-[var(--text-tertiary)]">
                    {t('bots.groupTasks.status.in_progress')} ({blackboard.activeStreams.length})
                  </span>
                  <ul className="flex flex-col gap-1">
                    {blackboard.activeStreams.map((stream) => (
                      <li
                        key={stream.id}
                        className="flex items-center justify-between gap-2 rounded-lg bg-[var(--surface)] px-2 py-1 text-12"
                      >
                        <span className="min-w-0 truncate text-[var(--text-primary)]">
                          {stream.title}
                        </span>
                        <span className="shrink-0 text-11 text-[var(--text-tertiary)]">
                          {stream.assigneeBotId ? `@${stream.assigneeBotId} · ` : ''}
                          {stream.status}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              {hasPendingBatch ? (
                <div className="flex flex-col gap-1">
                  <span className="text-11 font-medium text-[var(--text-tertiary)]">
                    MoCI / Doc / Git ({moCi.length + moDoc.length + moGit.length})
                  </span>
                  <div className="flex flex-col gap-1">
                    {(
                      [
                        ['moCi', 'MoCI', moCi],
                        ['moDoc', 'moDoc', moDoc],
                        ['moGit', 'MoGit', moGit],
                      ] as const
                    ).map(([slot, label, items]) =>
                      items.length > 0 ? (
                        <div
                          key={slot}
                          className="flex items-center justify-between gap-2 rounded-lg bg-[var(--surface)] px-2 py-1 text-12"
                        >
                          <span className="min-w-0 truncate text-[var(--text-secondary)]">
                            <strong className="font-medium text-[var(--text-primary)]">{label}</strong> ({items.length}):{' '}
                            {items.map((i) => i.note).join('；')}
                          </span>
                          {onUpdateBlackboard ? (
                            <button
                              type="button"
                              disabled={busy}
                              onClick={() => clearPendingSlot(slot)}
                              aria-label={`${label} clear`}
                              className="shrink-0 rounded-full px-1.5 py-0.5 text-11 text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                            >
                              <Check size={11} />
                            </button>
                          ) : null}
                        </div>
                      ) : null,
                    )}
                  </div>
                </div>
              ) : null}
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="flex flex-col gap-1">
              <span className="text-11 font-medium text-[var(--text-tertiary)]">
                {t('bots.groupTasks.blackboard.goal')}
              </span>
              <p className="text-12 leading-relaxed text-[var(--text-primary)]">
                {blackboard.goal || t('bots.groupTasks.blackboard.empty')}
              </p>
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-11 font-medium text-[var(--text-tertiary)]">
                {t('bots.groupTasks.blackboard.constraints')}
              </span>
              {blackboard.confirmedConstraints.length === 0 ? (
                <p className="text-12 text-[var(--text-tertiary)]">
                  {t('bots.groupTasks.blackboard.empty')}
                </p>
              ) : (
                <ul className="flex flex-col gap-1">
                  {blackboard.confirmedConstraints.map((constraint) => (
                    <li key={constraint.id} className="text-12 text-[var(--text-secondary)]">
                      • {constraint.text}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-11 font-medium text-[var(--text-tertiary)]">
                {t('bots.groupTasks.blackboard.openItems')}
              </span>
              {blackboard.openQuestionsAndGuesses.length === 0 ? (
                <p className="text-12 text-[var(--text-tertiary)]">
                  {t('bots.groupTasks.blackboard.empty')}
                </p>
              ) : (
                <ul className="flex flex-col gap-1">
                  {blackboard.openQuestionsAndGuesses.map((item) => {
                    const isGuess = item.kind === 'guess';
                    return (
                      <li
                        key={item.id}
                        className={cn(
                          'flex items-start justify-between gap-2 rounded-lg bg-[var(--surface)] px-2 py-1',
                          item.resolved && 'opacity-60',
                        )}
                      >
                        <span className="flex min-w-0 items-start gap-1.5">
                          {isGuess ? (
                            <ShieldAlert
                              size={12}
                              aria-hidden
                              className="mt-0.5 shrink-0 text-[var(--warning-fg)]"
                            />
                          ) : (
                            <HelpCircle
                              size={12}
                              aria-hidden
                              className="mt-0.5 shrink-0 text-[var(--text-secondary)]"
                            />
                          )}
                          <span className={cn('min-w-0 break-words', item.resolved && 'line-through')}>
                            {item.text}
                          </span>
                        </span>
                        {!item.resolved && onUpdateBlackboard ? (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => resolveItem(item.id)}
                            aria-label={t('bots.groupTasks.blackboard.resolveItem')}
                            className="shrink-0 rounded-full px-1.5 py-0.5 text-11 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                          >
                            <Check size={11} />
                          </button>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-11 font-medium text-[var(--text-tertiary)]">
                {t('bots.groupTasks.blackboard.todos')}
              </span>
              {blackboard.todos.length === 0 ? (
                <p className="text-12 text-[var(--text-tertiary)]">
                  {t('bots.groupTasks.blackboard.empty')}
                </p>
              ) : (
                <ul className="flex flex-col gap-1">
                  {blackboard.todos.map((todo) => (
                    <li key={todo.id}>
                      <button
                        type="button"
                        disabled={busy || !onUpdateBlackboard}
                        onClick={() => toggleTodo(todo.id)}
                        className="flex w-full items-center gap-1.5 rounded-lg bg-[var(--surface)] px-2 py-1 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                      >
                        <span
                          aria-hidden
                          className={cn(
                            'flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border border-[var(--border-default)]',
                            todo.done && 'bg-[var(--card-status-done)] text-[var(--surface)]',
                          )}
                        >
                          {todo.done ? <Check size={9} /> : null}
                        </span>
                        <span
                          className={cn(
                            'min-w-0 flex-1 truncate',
                            todo.done && 'line-through text-[var(--text-tertiary)]',
                          )}
                        >
                          {todo.text}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-11 font-medium text-[var(--text-tertiary)]">
                {t('bots.groupTasks.blackboard.artifacts')}
              </span>
              {blackboard.artifacts.length === 0 ? (
                <p className="text-12 text-[var(--text-tertiary)]">
                  {t('bots.groupTasks.blackboard.empty')}
                </p>
              ) : (
                <ul className="flex flex-col gap-1">
                  {blackboard.artifacts.map((artifact) => (
                    <li
                      key={artifact.path}
                      className="truncate rounded-lg bg-[var(--surface)] px-2 py-1 text-12 text-[var(--text-secondary)]"
                      title={artifact.path}
                    >
                      {artifact.label || artifact.path}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="flex flex-col gap-1">
              <span className="text-11 font-medium text-[var(--text-tertiary)]">
                {t('bots.groupTasks.blackboard.relayLog')}
              </span>
              {blackboard.recentActivity.length === 0 ? (
                <p className="text-12 text-[var(--text-tertiary)]">
                  {t('bots.groupTasks.blackboard.empty')}
                </p>
              ) : (
                <ul className="flex flex-col gap-1">
                  {blackboard.recentActivity.slice(-4).map((entry, idx) => (
                    <li key={`${entry.at}-${idx}`} className="text-12 text-[var(--text-secondary)]">
                      • {entry.summary}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </section>
      </div>
    </Collapse>
  );
}
