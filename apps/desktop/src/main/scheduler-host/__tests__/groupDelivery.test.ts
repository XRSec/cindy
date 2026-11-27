import { describe, expect, it, vi } from 'vitest';
import type { Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import {
  deliverScheduleToCindyGroup,
  validateCindyGroupTarget,
  type CindyGroupDeliveryService,
} from '../groupDelivery';
import { ScheduleNotifier, type ScheduleNotifierRuntime } from '../notifier';

const baseSchedule: Schedule = {
  id: 'sch-1',
  name: 'Daily Digest',
  prompt: 'Summarize today',
  kind: 'cron',
  cronExpr: '0 9 * * *',
  timezone: 'Asia/Shanghai',
  recurring: true,
  manual: false,
  agentKind: 'claude-code',
  workspaceKind: 'dialogue',
  useWorktree: false,
  targetGroupId: '11111111-1111-4111-8111-111111111111',
  notify: { desktop: false, feishu: false },
  status: 'active',
  createdAt: 1,
  updatedAt: 1,
};

const baseRun: ScheduleRun = {
  id: 'run-12345678',
  scheduleId: 'sch-1',
  firedAt: 1_700_000_000_000,
  finishedAt: 1_700_000_005_000,
  status: 'success',
  resultText: 'All checks passed.',
};

function makeService(overrides?: Partial<CindyGroupDeliveryService>): CindyGroupDeliveryService {
  return {
    getGroup: vi.fn(async () => ({
      ok: true as const,
      group: { id: baseSchedule.targetGroupId!, name: 'Dev Group', archived: false, dissolvedAt: null } as never,
    })),
    sendMessage: vi.fn(async () => ({ ok: true as const, messageId: 'msg-1' })),
    chatServer: {
      thread: vi.fn(async () => ({
        ok: true as const,
        root: { id: 'root-1', deleted: false },
        replies: [],
        hasMore: false,
      })),
      reply: vi.fn(async () => ({ ok: true as const, messageId: 'reply-1' })),
    } as never,
    ...overrides,
  };
}

describe('validateCindyGroupTarget', () => {
  it('rejects create/update when service is not ready, but allows fire-time transient absence', async () => {
    await expect(validateCindyGroupTarget(null, 'g1', 'create')).rejects.toThrow('not ready');
    await expect(validateCindyGroupTarget(null, 'g1', 'update')).rejects.toThrow('not ready');
    await expect(validateCindyGroupTarget(null, 'g1', 'fire')).resolves.toBeUndefined();
  });

  it('rejects inaccessible, archived, or dissolved groups', async () => {
    const denied = makeService({
      getGroup: vi.fn(async () => ({ ok: false as const, errorCode: 'PERMISSION_DENIED' as const, message: 'denied' })),
    });
    await expect(validateCindyGroupTarget(denied, 'g1', 'create')).rejects.toThrow('PERMISSION_DENIED');
    await expect(validateCindyGroupTarget(denied, 'g1', 'fire')).rejects.toThrow('PERMISSION_DENIED');

    const archived = makeService({
      getGroup: vi.fn(async () => ({
        ok: true as const,
        group: { id: 'g1', name: 'Old', archived: true } as never,
      })),
    });
    await expect(validateCindyGroupTarget(archived, 'g1', 'create')).rejects.toThrow('archived or dissolved');
  });

  it('allows transient chat errors on fire while rejecting on create', async () => {
    const transient = makeService({
      getGroup: vi.fn(async () => ({ ok: false as const, errorCode: 'REQUEST_TIMEOUT' as const, message: 'timeout' })),
    });
    await expect(validateCindyGroupTarget(transient, 'g1', 'create')).rejects.toThrow('REQUEST_TIMEOUT');
    await expect(validateCindyGroupTarget(transient, 'g1', 'fire')).resolves.toBeUndefined();
  });

  it('validates optional thread root message existence and deletion state', async () => {
    const svc = makeService();
    await expect(validateCindyGroupTarget(svc, 'g1', 'create', 'root-1')).resolves.toBeUndefined();
    expect(svc.chatServer?.thread).toHaveBeenCalledWith({ groupId: 'g1', rootId: 'root-1' });

    const deletedRoot = makeService({
      chatServer: {
        ...makeService().chatServer!,
        thread: vi.fn(async () => ({
          ok: true as const,
          root: { id: 'root-1', deleted: true },
          replies: [],
          hasMore: false,
        }) as never),
      },
    });
    await expect(validateCindyGroupTarget(deletedRoot, 'g1', 'create', 'root-1')).rejects.toThrow('deleted');
  });
});

describe('deliverScheduleToCindyGroup & ScheduleNotifier', () => {
  it('posts to main group timeline when no thread root is set', async () => {
    const svc = makeService();
    await deliverScheduleToCindyGroup(svc, baseSchedule, baseRun, 'Hello group');
    expect(svc.sendMessage).toHaveBeenCalledWith({
      groupId: baseSchedule.targetGroupId,
      text: 'Hello group',
      clientId: `schedule-run:${baseRun.id}`,
      mentions: { all: false, botIds: [] },
    });
    expect(svc.chatServer?.reply).not.toHaveBeenCalled();
  });

  it('posts to group thread via chatServer.reply when targetGroupThreadRootId is set', async () => {
    const svc = makeService();
    await deliverScheduleToCindyGroup(
      svc,
      { ...baseSchedule, targetGroupThreadRootId: 'root-1' },
      baseRun,
      'Hello thread',
    );
    expect(svc.chatServer?.reply).toHaveBeenCalledWith({
      groupId: baseSchedule.targetGroupId,
      rootId: 'root-1',
      text: 'Hello thread',
      clientId: `schedule-run:${baseRun.id}`,
      mentions: { all: false, botIds: [] },
    });
    expect(svc.sendMessage).not.toHaveBeenCalled();
  });

  it('integrates with ScheduleNotifier: ignores personal mute, skips mobile push, and respects silentWhenIdle failure dedup', async () => {
    const svc = makeService();
    const sendMobileSessionNotify = vi.fn();
    const hasUnrecoveredMatchingFailure = vi.fn(async () => false);
    const runtime: ScheduleNotifierRuntime = {
      getMobileNotifyGeneration: () => 1,
      isSessionNotificationsMutedSync: () => true,
      showSessionNotification: vi.fn(),
      sendMobileSessionNotify,
    };
    const notifier = new ScheduleNotifier(
      {
        feishuIm: { getOwnerOpenId: () => null, sendMarkdownText: vi.fn() } as never,
        logger: { warn: vi.fn() },
        shouldNotifyDesktop: () => false,
        isRunAlertShownElsewhere: () => false,
        hasUnrecoveredMatchingFailure,
        cindyGroupPublisher: (schedule, run, text) => deliverScheduleToCindyGroup(svc, schedule, run, text),
      },
      runtime,
    );

    await notifier.notify(baseSchedule, { ...baseRun, sessionId: 'sess-1' });
    expect(svc.sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMobileSessionNotify).not.toHaveBeenCalled();

    // silentWhenIdle deduplicates unrecovered matching failure
    hasUnrecoveredMatchingFailure.mockResolvedValueOnce(true);
    await notifier.notify(
      { ...baseSchedule, silentWhenIdle: true },
      { ...baseRun, status: 'failed', errorMsg: 'boom' },
    );
    expect(svc.sendMessage).toHaveBeenCalledTimes(1);
  });
});
