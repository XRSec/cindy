import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LearnRunPublic } from '../../../shared/learnTypes';

const mocks = vi.hoisted(() => ({
  setSessionProvider: vi.fn(),
}));

vi.mock('@cindy/maker-core', () => ({
  isTerminalAgentErrorEvent: vi.fn(() => false),
}));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../localDb/ipc/sessionCreatedBroadcast.js', () => ({ emitSessionCreated: vi.fn() }));
vi.mock('../../authManager', () => ({ getCurrentDataOwnerId: () => 'u1' }));
vi.mock('../../i18n.desktop.js', () => ({ getResolvedMainLocale: () => 'en' }));
vi.mock('../../maker-ipc/register.js', () => ({ wireSessionToIpc: vi.fn() }));
vi.mock('../../localDb/ipc/messages.js', () => ({ createMessage: vi.fn(async () => {}) }));
vi.mock('../../localDb/client/current', () => ({ getDbClient: () => ({ drizzle: {} }) }));
vi.mock('../../localDb/schema', () => ({ messages: {}, sessions: {} }));
vi.mock('../../maker-host/engineKind.js', () => ({
  PluginEngineUnsupportedError: class extends Error {},
}));
vi.mock('../../maker-host/session-provider-store.js', () => ({
  getSessionProvider: () => 'google-antigravity-subscription',
  setSessionProvider: mocks.setSessionProvider,
}));
vi.mock('../../maker-host/model-route-guard-live.js', () => ({
  resolveNewTaskDefaultModelRoute: vi.fn(async () => ({
    model: 'gemini-3-flash',
    providerId: 'google-antigravity-subscription',
  })),
  resolveLenientSessionRoute: vi.fn(async () => ({
    model: 'gemini-3-flash',
    providerId: 'google-antigravity-subscription',
    degraded: false,
  })),
}));
vi.mock('../../maker-ipc/agentHandoffPendingSingleton.js', () => ({
  agentHandoffPending: { peek: vi.fn(), consume: vi.fn() },
}));
vi.mock('../../maker-host/memory-settings-store.js', () => ({
  readMemorySettings: () => ({ maker: false }),
}));
vi.mock('../../localDb/conversationSearch.pure', () => ({
  visibleMessageTextForConversationSearch: () => '',
}));
vi.mock('../../localDb/chatHistorySearch', () => ({
  searchChatHistoryHybrid: vi.fn(async () => ({ hits: [], sessions: {}, nextCursor: null, vectorUsed: false })),
}));
vi.mock('../../scheduler-host/runners/_shared', () => ({ backfillSessionMeta: vi.fn(async () => {}) }));
vi.mock('../../skillhub/snapshot', () => ({ computeTwoDirDiff: vi.fn(async () => []) }));
vi.mock('../diff', () => ({ computeExcludedOldSideRemovals: vi.fn(() => []) }));
vi.mock('../redaction', () => ({ redactSensitive: (text: string) => ({ text, redactedCount: 0 }) }));
vi.mock('../runStore', () => ({
  LearnRunStore: class {
    private runs = new Map<string, LearnRunPublic>();
    async load() {}
    list() { return [...this.runs.values()]; }
    get(runId: string) { return this.runs.get(runId); }
    async put(run: LearnRunPublic) { this.runs.set(run.runId, run); }
  },
}));
vi.mock('../apply', () => ({
  applyProposal: vi.fn(),
  resolveInstalledSkillDir: vi.fn(() => '/tmp/skills/test'),
}));
vi.mock('../profile', () => ({ collectUserProfile: vi.fn(async () => ({ block: '', used: false })) }));
vi.mock('../skillsIndex', () => ({
  formatSkillsIndexBlock: () => '',
  listInstalledSkills: vi.fn(async () => []),
}));
vi.mock('../staging', () => ({
  cleanupStaging: vi.fn(async () => {}),
  collectProposalFiles: vi.fn(async () => ({ files: [], violations: [] })),
  computeTargetDirFingerprint: vi.fn(async () => 'hash'),
  createStagingDir: vi.fn(async () => '/tmp/staging/run-1'),
  freezeProposal: vi.fn(),
  renameProposalDir: vi.fn(),
  scanStaging: vi.fn(async () => ({ candidates: [] })),
  stagingDirForRun: vi.fn(() => '/tmp/staging/run-1'),
  sweepOrphans: vi.fn(async () => {}),
  unfreezeProposal: vi.fn(),
  writeReferenceFiles: vi.fn(),
}));

import { resetLearnController, startLearnHost } from '../index';

describe('startLearnHost createSession providerId forwarding', () => {
  beforeEach(async () => {
    mocks.setSessionProvider.mockClear();
    await resetLearnController();
  });

  afterEach(async () => {
    await resetLearnController();
  });

  it('forwards route.providerId to deps.maker.createSession when present', async () => {
    const fakeSession = {
      id: 'fake-learn-session',
      send: vi.fn(async () => ({ accepted: true })),
      onEvent: vi.fn(() => () => {}),
      abort: vi.fn(async () => {}),
    };
    const createSession = vi.fn(async () => fakeSession as never);

    const controller = startLearnHost({
      maker: {
        on: () => () => {},
        getSessionMeta: vi.fn(async () => ({
          agentKind: 'antigravity',
          model: 'gemini-3-flash',
          workDir: '/tmp/work',
        })),
        createSession,
      } as never,
      broadcast: vi.fn(),
    });

    await controller.startLearn({
      input: 'learn provider forwarding',
      sourceKind: 'freetext',
      originSessionId: 'origin-1',
    });

    await vi.waitFor(() => {
      expect(createSession).toHaveBeenCalledTimes(1);
    });
    expect(mocks.setSessionProvider).toHaveBeenCalledWith(expect.any(String), 'google-antigravity-subscription');
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'antigravity',
        model: 'gemini-3-flash',
        providerId: 'google-antigravity-subscription',
      }),
    );
  });
});
