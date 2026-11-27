import type { Logger, Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import type { BotGroupChatService } from '../maker-ipc/botGroupChatService.js';

export type CindyGroupDeliveryService = Pick<BotGroupChatService, 'getGroup' | 'sendMessage' | 'chatServer'>;

const PERMANENT_GROUP_ERRORS = new Set<string>([
  'NOT_FOUND',
  'PERMISSION_DENIED',
  'GROUP_ARCHIVED',
  'GROUP_DISSOLVED',
  'CONVERSATION_NOT_FOUND',
]);

/**
 * Validate that the target Cindy group (and optional thread root) exists, is active,
 * and is accessible to the current account.
 */
export async function validateCindyGroupTarget(
  service: CindyGroupDeliveryService | null | undefined,
  targetGroupId: string,
  operation: 'create' | 'update' | 'fire',
  threadRootId?: string,
  logger?: Logger,
): Promise<void> {
  if (!service) {
    if (operation === 'fire') {
      logger?.warn?.('[scheduler-host] skipping fire-time group validation: group chat service not ready', {
        targetGroupId,
      });
      return;
    }
    throw new Error('Cindy group chat service is not ready');
  }

  const groupRes = await service.getGroup(targetGroupId);
  if (!groupRes.ok) {
    const code = groupRes.errorCode ?? 'UNKNOWN';
    if (operation !== 'fire' || PERMANENT_GROUP_ERRORS.has(code)) {
      throw new Error(`Target group unavailable: ${code}`);
    }
    logger?.warn?.('[scheduler-host] transient group validation failure; allowing fire to proceed', {
      targetGroupId,
      errorCode: code,
    });
    return;
  }

  if (groupRes.group.archived || groupRes.group.dissolvedAt) {
    throw new Error('Target group is archived or dissolved');
  }

  if (threadRootId) {
    if (!service.chatServer?.thread || !service.chatServer?.reply) {
      throw new Error('Target group thread requires Cindy Chat Server');
    }
    const threadRes = await service.chatServer.thread({ groupId: targetGroupId, rootId: threadRootId });
    if (!threadRes.ok) {
      const code = threadRes.errorCode ?? 'UNKNOWN';
      if (operation !== 'fire' || PERMANENT_GROUP_ERRORS.has(code)) {
        throw new Error(`Target group thread unavailable: ${code}`);
      }
      logger?.warn?.('[scheduler-host] transient group thread validation failure; allowing fire to proceed', {
        targetGroupId,
        threadRootId,
        errorCode: code,
      });
      return;
    }
    if (threadRes.root.deleted) {
      throw new Error('Target group thread root message has been deleted');
    }
  }
}

/**
 * Deliver a formatted schedule run summary to a Cindy group chat (or thread within it).
 */
export async function deliverScheduleToCindyGroup(
  service: CindyGroupDeliveryService | null | undefined,
  schedule: Schedule,
  run: ScheduleRun,
  text: string,
  logger?: Logger,
): Promise<void> {
  const groupId = schedule.targetGroupId?.trim();
  if (!groupId) return;
  if (!service) {
    logger?.warn?.('[scheduler-notifier] cindy group delivery skipped: group chat service not ready', {
      scheduleId: schedule.id,
      runId: run.id,
      groupId,
    });
    return;
  }

  const clientId = `schedule-run:${run.id}`;
  const safeText = text.trim().slice(0, 8000);
  if (!safeText) return;

  const threadRootId = schedule.targetGroupThreadRootId?.trim();
  if (threadRootId) {
    if (!service.chatServer?.reply) {
      logger?.warn?.('[scheduler-notifier] cindy group thread delivery skipped: chatServer.reply unavailable', {
        scheduleId: schedule.id,
        runId: run.id,
        groupId,
        threadRootId,
      });
      return;
    }
    const res = await service.chatServer.reply({
      groupId,
      rootId: threadRootId,
      text: safeText,
      clientId,
      mentions: { all: false, botIds: [] },
    });
    if (!res.ok) {
      logger?.warn?.('[scheduler-notifier] cindy group thread reply failed', {
        scheduleId: schedule.id,
        runId: run.id,
        groupId,
        threadRootId,
        errorCode: res.errorCode,
      });
    }
    return;
  }

  const res = await service.sendMessage({
    groupId,
    text: safeText,
    clientId,
    mentions: { all: false, botIds: [] },
  });
  if (!res.ok) {
    logger?.warn?.('[scheduler-notifier] cindy group sendMessage failed', {
      scheduleId: schedule.id,
      runId: run.id,
      groupId,
      errorCode: res.errorCode,
      message: res.message,
    });
  }
}
