import '../usage/referenceModelPricing.js';
import '../usage/usageHistory.js';
import { recordSessionTurnSpend, recordSessionTurnTokens } from '../sessionSpendBroadcaster.js';
import { recordTurnUsageOnMessage } from '../turnCostBroadcaster.js';
import { rebroadcastTodaySpend, recordModelTurnUsage } from '../usageBroadcaster.js';
import { bindTurnUsagePorts } from './turnUsagePorts.js';

bindTurnUsagePorts({
  recordSessionTurnSpend: (...args) => recordSessionTurnSpend(...args),
  recordSessionTurnTokens: (...args) => recordSessionTurnTokens(...args),
  recordTurnUsageOnMessage: (...args) => recordTurnUsageOnMessage(...args),
  rebroadcastTodaySpend: (...args) => rebroadcastTodaySpend(...args),
  recordModelTurnUsage: (...args) => recordModelTurnUsage(...args),
});

export * from './sessionAntigravityTurnUsageCore.js';
