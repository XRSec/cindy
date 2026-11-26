import type { AgentTaskStatus } from '@cindy/maker-shared/agent-task';

export interface AntigravityChildStepToolCall {
  name: string;
  summary?: string;
}

export interface AntigravityChildStep {
  stepIndex: number;
  createdAt?: string;
  model?: string;
  text?: string;
  toolCalls: AntigravityChildStepToolCall[];
}

export interface AntigravitySubagentRecord {
  childConversationId: string;
  toolUseId?: string;
  title?: string;
  subagentType?: string;
  status: AgentTaskStatus;
  stateDetail?: string;
  lastToolName?: string;
  liveSummary?: string;
  model?: string;
  totalTokens?: number;
  toolUses?: number;
  durationMs?: number;
  startedAtMs?: number;
  completedAtMs?: number;
  summary?: string;
  /** Populated when `focusId` requests full detail for a specific subagent. */
  prompt?: string;
  finalReport?: string;
  steps?: AntigravityChildStep[];
}

export interface AntigravitySessionSubagentsResult {
  subagents: AntigravitySubagentRecord[];
}
