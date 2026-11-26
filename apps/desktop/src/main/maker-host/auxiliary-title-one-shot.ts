import { activeOwnerScopeKey } from '../appSessionState.js';
import { isAgentOneShotRouteDisabled } from './model-route-guard-live.js';
import { readAuxiliaryModelSettings } from '../utility-model/auxiliary-model-settings-store.js';
import {
  agentSupportsOneShot,
  requestUtilityText,
} from '../utility-model/oneShotCandidates.js';
import {
  getEffectiveAuxiliaryModelChain,
  getEffectiveAuxiliaryModelChainSnapshot,
} from '../utility-model/resolveAuxiliaryModelChain.js';
import { getMaker } from './index.js';
import type { TitleOneShotDeps, TitleOneShotResult } from './title-one-shot.js';
import {
  createAuxiliaryTitleOneShotCore,
  type AuxiliaryTextRequest,
  type AuxiliaryTextResult,
  type AuxiliaryTitleRuntimeDeps,
  type TitleRequest,
} from './auxiliaryTitleOneShotCore.js';

export type { AuxiliaryTextRequest, AuxiliaryTextResult };

const core = createAuxiliaryTitleOneShotCore({
  readModels: () => readAuxiliaryModelSettings().models,
  readOwnerScope: () => activeOwnerScopeKey(),
  getEffectiveAuxiliaryModelChain: () => getEffectiveAuxiliaryModelChain(),
  getEffectiveAuxiliaryModelChainSnapshot: () => getEffectiveAuxiliaryModelChainSnapshot(),
  agentSupportsOneShot: (agentKind) => agentSupportsOneShot(agentKind),
  isAgentOneShotRouteDisabled: (agentKind, model) => isAgentOneShotRouteDisabled(agentKind, model),
  getMaker: () => getMaker(),
  requestText: (prompt, opts) => requestUtilityText(getMaker(), prompt, opts),
});

export function requestAuxiliaryText(
  args: AuxiliaryTextRequest,
  deps?: Partial<AuxiliaryTitleRuntimeDeps>,
): Promise<AuxiliaryTextResult> {
  return core.requestAuxiliaryText(args, deps);
}

export async function generateTitleWithAuxiliaryModel(
  args: TitleRequest,
  _legacyDeps?: TitleOneShotDeps,
  runtimeDeps?: Partial<AuxiliaryTitleRuntimeDeps>,
): Promise<string | null> {
  return core.generateTitleWithAuxiliaryModel(args, runtimeDeps);
}

export async function generateTitleWithAuxiliaryModelResult(
  args: TitleRequest,
  _legacyDeps?: TitleOneShotDeps,
  runtimeDeps?: Partial<AuxiliaryTitleRuntimeDeps>,
): Promise<TitleOneShotResult> {
  return core.generateTitleWithAuxiliaryModelResult(args, runtimeDeps);
}

/**
 * Wait briefly for the owning agent to publish a native session title (e.g. ACP `session_info_update`),
 * polling briefly if the lazy session is still starting up, then returning undefined on timeout/error.
 */
export async function readNativeSessionTitle(
  sessionId: string,
  timeoutMs = 5_000,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  let session = getMaker().getSession(sessionId);
  if (!session) {
    const attachDeadline = Math.min(deadline, Date.now() + 2_500);
    while (!session && Date.now() < attachDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      session = getMaker().getSession(sessionId);
    }
  }
  if (!session) return undefined;
  const remaining = Math.max(0, deadline - Date.now());
  return session.waitForSessionTitle ? session.waitForSessionTitle(remaining) : session.getSessionTitle?.();
}
