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

export interface AntigravitySwarmGroupInfo {
  id: string;
  title: string;
  goal?: string;
}

export interface AntigravityChildCommandRecord {
  /** Native Antigravity task identifier (`<childConvId>/task-<stepIdx>`). */
  taskId: string;
  title: string;
  command?: string;
  status: AgentTaskStatus;
  isBackground?: boolean;
  startedAtMs?: number;
  completedAtMs?: number;
  durationMs?: number;
  updatedAtMs?: number;
  liveOutputLine?: string;
}

export interface AntigravitySubagentRecord {
  childConversationId: string;
  /** Parent subagent/worker conversation UUID when nested (`depth >= 1`). Omitted for direct root children. */
  parentConversationId?: string;
  /** Nesting depth relative to session root (`0` = direct child, `1` = grandchild, `2` = great-grandchild). */
  depth?: number;
  toolUseId?: string;
  /** Parent `run_workflow` task id (`<ownerConvId>/task-<n>`) when spawned by a workflow. */
  workflowTaskId?: string;
  /** True when discovered from `.system_generated/swarm/members.json` (even if currently stopped/resting). */
  isSwarmMember?: boolean;
  title?: string;
  subagentType?: string;
  status: AgentTaskStatus;
  /** Native `/swarm` worker runtime state (`working` | `starting` | `waiting`). */
  swarmState?: 'working' | 'starting' | 'waiting';
  /** Native `/swarm` overall title from `plan.json` / `members.json`. */
  swarmTitle?: string;
  /** Native `/swarm` thread group from `plan.json` `threads[]`. */
  swarmGroup?: AntigravitySwarmGroupInfo;
  stateDetail?: string;
  lastToolName?: string;
  liveSummary?: string;
  /** Latest non-empty terminal output line from an active `tasks/task-<n>.log` (or live thinking preview). */
  liveOutputLine?: string;
  /** Most recent observed activity timestamp across transcript steps, board posts, and task log writes. */
  lastActivityAtMs?: number;
  /** Background or active long-running `run_command` tasks spawned inside this subagent/worker. */
  childCommands?: AntigravityChildCommandRecord[];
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
