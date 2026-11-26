/**
 * Shared contract, patch extraction, slash command parsing, and lane/route helpers
 * for group shared blackboard and `/new` context epoch reset.
 */
import { describe, expect, it } from 'vitest';
import {
  extractAndStripBlackboardPatch,
  formatThreadLaneId,
  parseGroupIdFromRouteKey,
  parseGroupSlashCommand,
} from '../groupTaskOrchestration.js';

const GROUP_CONVERSATION_LANE_RE =
  /^group:[^:]+:access:(?:owner|tools):[1-9][0-9]*(?::mask:[^:]+)?(?::thread:[^:]+)?$/;

describe('extractAndStripBlackboardPatch', () => {
  it('strips case-insensitive tags, unwraps json fences, and trims trailing whitespace', () => {
    const raw = [
      'Here is the updated plan.',
      '',
      '<CINDY-BLACKBOARD-PATCH>',
      '```json',
      '{"status":"in_progress","requestMoCi":"Run desktop unit tests","addConstraints":["Use SQLite"]}',
      '```',
      '</cindy-blackboard-patch>   ',
      '',
    ].join('\n');

    const { cleanReply, patches } = extractAndStripBlackboardPatch(raw);
    expect(cleanReply).toBe('Here is the updated plan.');
    expect(patches).toEqual([
      {
        status: 'in_progress',
        requestMoCi: 'Run desktop unit tests',
        addConstraints: ['Use SQLite'],
      },
    ]);
  });

  it('ignores malformed JSON without throwing and preserves surrounding text', () => {
    const raw = [
      'Line 1',
      '<cindy-blackboard-patch>{not valid json</cindy-blackboard-patch>',
      '<cindy-blackboard-patch>{"activityNote":"ok"}</cindy-blackboard-patch>',
    ].join('\n');

    const { cleanReply, patches } = extractAndStripBlackboardPatch(raw);
    expect(cleanReply).toBe('Line 1');
    expect(patches).toEqual([{ activityNote: 'ok' }]);
  });
});

describe('parseGroupSlashCommand', () => {
  it.each([
    ['/new', { command: 'new', goal: '', raw: '/new' }],
    ['/new   ', { command: 'new', goal: '', raw: '/new' }],
    ['/new @moAdmin Start next sprint', { command: 'new', goal: '@moAdmin Start next sprint', raw: '/new @moAdmin Start next sprint' }],
    ['/blackboard', { command: 'blackboard', action: 'show', raw: '/blackboard' }],
    ['/BB share', { command: 'blackboard', action: 'share', raw: '/BB share' }],
    ['/bb reset', { command: 'blackboard', action: 'reset', raw: '/bb reset' }],
  ] as const)('parses %s', (input, expected) => {
    expect(parseGroupSlashCommand(input)).toEqual(expected);
  });

  it.each(['hello', '/handoff foo', '/digest', '/archive', '/newsletter foo', '/bb unknown'])(
    'returns null for %s',
    (input) => {
      expect(parseGroupSlashCommand(input)).toBeNull();
    },
  );
});

describe('formatThreadLaneId', () => {
  it('uses __r without colons so GROUP_CONVERSATION_LANE continues to match', () => {
    expect(formatThreadLaneId('msg-100', 0)).toBe('msg-100');
    expect(formatThreadLaneId('msg-100', 2)).toBe('msg-100__r2');
    const routeKey = `group:grp-1:access:tools:1:thread:${formatThreadLaneId('msg-100', 2)}`;
    expect(GROUP_CONVERSATION_LANE_RE.test(routeKey)).toBe(true);
  });
});

describe('parseGroupIdFromRouteKey', () => {
  it.each([
    ['group:grp-1', 'grp-1'],
    ['group:grp-2:access:owner:1:thread:msg-9', 'grp-2'],
    ['dm:bot-1', null],
    ['', null],
  ] as const)('parses %s -> %s', (input, expected) => {
    expect(parseGroupIdFromRouteKey(input)).toBe(expected);
  });
});
