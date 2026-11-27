import type { AgentTaskStatus } from '@cindy/maker-shared/agent-task';

export interface AntigravityChildStepToolCall {
  name: string;
  summary?: string;
  /** Formatted tool input JSON (populated when focused detail is requested). */
  inputJson?: string;
  /** Tool execution output paired from subsequent GENERIC step (populated when focused). */
  result?: string;
  isError?: boolean;
  /** False while the tool call is still executing (`GENERIC:RUNNING` or open tail). */
  done?: boolean;
}

export interface AntigravityChildStep {
  stepIndex: number;
  createdAt?: string;
  model?: string;
  thinking?: string;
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
