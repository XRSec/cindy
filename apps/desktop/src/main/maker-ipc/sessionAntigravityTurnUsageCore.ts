import type { AgentEvent, Session, UsageSnapshot } from '@cindy/maker-core';
import { buildTurnUsageDetails } from '../../shared/turnUsageDetails.js';
import type { RegionalMoney } from '../../shared/regionalMoney.js';
import { getReferenceModelPricing } from '../usage/referenceModelPricingCore.js';
import { mayRecordTurnUsage } from '../usage/turnUsageAdmission.js';
import { antigravitySubscriptionUsageModelKey, getSubscriptionValuePriceFor } from '../usage/usageModelKeys.js';
import { computePriceQuoteTurnMoney, normalizeModelIdForPricing } from '../usage/turnCostCalculator.js';
import {
  rebroadcastTodaySpend,
  recordModelTurnUsage,
  recordSessionTurnSpend,
  recordSessionTurnTokens,
  recordTurnUsageOnMessage,
} from './turnUsagePorts.js';

const ANTIGRAVITY_PROVIDER_ID = 'google-antigravity-subscription';
const lastRecordedGeneration = new WeakMap<Session, number>();

export interface RecordSessionAntigravityTurnUsageDeps {
  readonly turnModelPromiseBySession: Map<string, Promise<string>>;
  readonly readSessionModelForUsage: (sessionId: string) => Promise<string>;
  readonly unpricedSubscriptionValueMarker: () => RegionalMoney;
}

function nonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

/**
 * Records per-turn Antigravity ACP token usage into `daily_model_usage` and
 * message usage details so Antigravity appears in total usage & breakdown views.
 */
export function recordSessionAntigravityTurnUsage(
  deps: RecordSessionAntigravityTurnUsageDeps,
  session: Session,
  event: AgentEvent,
  turnAssistantPersistId: string | undefined,
): void {
  if (event.type !== 'done' || event.source !== 'antigravity') return;
  if (
    event.turnScope === 'background' ||
    event.runtimeRecovery ||
    session.remoteHostId ||
    session.agentDeviceId
  ) {
    return;
  }
  const pendingModelPromise = deps.turnModelPromiseBySession.get(session.id);
  deps.turnModelPromiseBySession.delete(session.id);

  const data = event.data as { usage?: UsageSnapshot; usageModel?: unknown } | undefined;
  const raw = data?.usage;
  if (!raw || typeof raw !== 'object') return;

  const inputTokens = nonNegInt(raw.inputTokens);
  let outputTokens = nonNegInt(raw.outputTokens);
  const cacheReadTokens = nonNegInt(raw.cacheReadTokens);
  const cacheCreateTokens = nonNegInt(raw.cacheCreateTokens);
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheCreateTokens === 0) {
    outputTokens = nonNegInt(raw.tokenUsage);
  }
  const totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheCreateTokens;
  if (totalTokens <= 0) return;

  const generation = event.sessionTurnGeneration ?? session.getTurnGeneration();
  if (generation <= (lastRecordedGeneration.get(session) ?? -1)) return;
  lastRecordedGeneration.set(session, generation);

  if (!mayRecordTurnUsage()) return;

  const explicitUsageModel =
    typeof data?.usageModel === 'string' && data.usageModel.trim() ? data.usageModel.trim() : '';
  const recordedAt = Date.now();
  const modelPromise = explicitUsageModel
    ? Promise.resolve(explicitUsageModel)
    : (pendingModelPromise ?? deps.readSessionModelForUsage(session.id));

  void modelPromise.catch(() => session.model).then(async (resolvedModel) => {
    if (!mayRecordTurnUsage()) return;
    const turnModel = resolvedModel || session.model || '';
    const normalizedModel = normalizeModelIdForPricing(turnModel);
    const pricing = getReferenceModelPricing();
    const quote = normalizedModel
      ? getSubscriptionValuePriceFor('antigravity', normalizedModel, pricing)
      : undefined;
    const computed = quote
      ? computePriceQuoteTurnMoney({
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreateTokens,
        }, quote)
      : null;
    const money: RegionalMoney = computed ?? deps.unpricedSubscriptionValueMarker();

    await Promise.resolve(recordModelTurnUsage({
      sessionId: session.id,
      agentKind: 'antigravity',
      model: antigravitySubscriptionUsageModelKey(normalizedModel || 'antigravity'),
      recordedAt,
      attribution: { billingSource: 'subscription', provider: ANTIGRAVITY_PROVIDER_ID },
      money,
      inputTokensDelta: inputTokens,
      outputTokensDelta: outputTokens,
      cacheReadTokensDelta: cacheReadTokens,
      cacheCreateTokensDelta: cacheCreateTokens,
    })).finally(() => {
      if (mayRecordTurnUsage()) void rebroadcastTodaySpend();
    });

    if (!mayRecordTurnUsage()) return;
    void Promise.resolve(recordSessionTurnTokens(session.id, totalTokens)).catch(() => {});

    if (computed && computed.amount > 0) {
      void Promise.resolve(recordSessionTurnSpend(session.id, computed)).catch(() => {});
    }

    if (turnAssistantPersistId) {
      const turnUsageDetails = buildTurnUsageDetails({
        billingSource: 'subscription',
        providerId: ANTIGRAVITY_PROVIDER_ID,
        model: turnModel,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreateTokens,
        perModelTokens: [{
          billingSource: 'subscription',
          providerId: ANTIGRAVITY_PROVIDER_ID,
          model: turnModel,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheCreateTokens,
        }],
        ...(computed ? { money: computed } : {}),
      });
      await recordTurnUsageOnMessage({
        sessionId: session.id,
        clientId: turnAssistantPersistId,
        turnUsageDetails,
      });
    }
  }).catch(() => {});
}
