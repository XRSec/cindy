/**
 * antigravityDiffAndVerbParity.test.ts
 * ---------------------------------------------------------------------------
 * Unit tests for Antigravity file diff sources / +N -N stats (`diffStats.ts`)
 * and verb aggregation (`verbAggregator.ts`), covering native tool names as
 * well as ACP-wrapped (`Run <tool>`, `default_api:<tool>`) forms.
 */

import { describe, expect, it } from 'vitest';

import {
  DIFF_MAX_SEGMENTS,
  diffSourcesForToolCall,
  requestToolDiffDetails,
  statsForToolCall,
} from '@/lib/agent-actions/diffStats';
import { verbForTool } from '@/lib/agent-actions/verbAggregator';

describe('verbForTool — Antigravity file tools', () => {
  it.each([
    ['read_file', 'read'],
    ['view_file', 'read'],
    ['list_dir', 'read'],
    ['edit_file', 'edited'],
    ['replace_file_content', 'edited'],
    ['multi_replace_file_content', 'edited'],
    ['write_file', 'created'],
    ['write_to_file', 'created'],
    ['create_file', 'created'],
    ['write_text_file', 'created'],
    ['fs/write_text_file', 'created'],
    ['Run read_file', 'read'],
    ['default_api:read_file', 'read'],
    ['Run default_api:edit_file', 'edited'],
    ['default_api:fs/write_text_file', 'created'],
  ] as const)('maps %s to %s', (toolName, expectedVerb) => {
    expect(verbForTool(toolName)).toBe(expectedVerb);
  });
});

describe('diffSourcesForToolCall & statsForToolCall — Antigravity file tools', () => {
  it('returns null for read-only Antigravity tools (read_file, view_file, list_dir)', () => {
    expect(statsForToolCall('read_file', { Path: '/repo/README.md' })).toBeNull();
    expect(statsForToolCall('view_file', { AbsolutePath: '/repo/README.md' })).toBeNull();
    expect(statsForToolCall('list_dir', { DirectoryPath: '/repo' })).toBeNull();
    expect(statsForToolCall('Run read_file', { Path: '/repo/README.md' })).toBeNull();
  });

  it('computes +N/-N stats for edit_file (Target/Replacement) and ACP-wrapped forms', () => {
    const input = {
      Path: '/repo/src/app.ts',
      Target: 'const a = 1;\nconst b = 2;',
      Replacement: 'const a = 1;\nconst b = 3;\nconst c = 4;',
    };
    expect(statsForToolCall('edit_file', input)).toEqual({ add: 2, del: 1 });
    expect(statsForToolCall('Run edit_file', input)).toEqual({ add: 2, del: 1 });
    expect(statsForToolCall('default_api:edit_file', input)).toEqual({ add: 2, del: 1 });
  });

  it('computes pure deletions when edit_file Replacement is empty string', () => {
    expect(
      statsForToolCall('edit_file', {
        Path: '/repo/src/app.ts',
        Target: 'remove line 1\nremove line 2',
        Replacement: '',
      }),
    ).toEqual({ add: 0, del: 2 });
  });

  it('computes +N/-N stats for replace_file_content (TargetContent/ReplacementContent)', () => {
    expect(
      statsForToolCall('replace_file_content', {
        TargetFile: '/repo/src/app.ts',
        TargetContent: 'old line',
        ReplacementContent: 'new line 1\nnew line 2',
      }),
    ).toEqual({ add: 2, del: 1 });
  });

  it('sums ReplacementChunks for multi_replace_file_content and caps at DIFF_MAX_SEGMENTS', async () => {
    expect(
      statsForToolCall('multi_replace_file_content', {
        TargetFile: '/repo/src/app.ts',
        ReplacementChunks: [
          { TargetContent: 'alpha', ReplacementContent: 'beta' },
          { Target: '', Replacement: 'extra 1\nextra 2' },
        ],
      }),
    ).toEqual({ add: 3, del: 1 });

    const oversizedChunks = Array.from({ length: DIFF_MAX_SEGMENTS + 5 }, (_, index) => ({
      TargetContent: `old-${index}`,
      ReplacementContent: `new-${index}`,
    }));
    const sources = diffSourcesForToolCall('multi_replace_file_content', {
      TargetFile: '/repo/src/app.ts',
      ReplacementChunks: oversizedChunks,
    });
    expect(sources?.truncated).toBe(true);
    expect(sources?.segments).toHaveLength(DIFF_MAX_SEGMENTS);
    expect(
      statsForToolCall('multi_replace_file_content', {
        TargetFile: '/repo/src/app.ts',
        ReplacementChunks: oversizedChunks,
      }),
    ).toBeNull();

    const asyncResult = await requestToolDiffDetails('multi_replace_file_content', {
      TargetFile: '/repo/src/app.ts',
      ReplacementChunks: oversizedChunks,
    });
    expect(asyncResult?.truncated).toBe(true);
    expect(asyncResult?.segments).toHaveLength(DIFF_MAX_SEGMENTS);
  });

  it.each([
    ['write_file', { Path: '/repo/a.ts', Content: 'line 1\nline 2' }, { add: 2, del: 0 }],
    [
      'write_to_file',
      { TargetFile: '/repo/b.ts', CodeContent: 'x\ny\nz' },
      { add: 3, del: 0 },
    ],
    ['create_file', { Path: '/repo/c.txt', Text: 'hello' }, { add: 1, del: 0 }],
    ['write_text_file', { path: '/repo/d.txt', content: 'one\ntwo' }, { add: 2, del: 0 }],
    [
      'fs/write_text_file',
      { path: '/repo/e.txt', content: 'alpha\nbeta\ngamma' },
      { add: 3, del: 0 },
    ],
    [
      'Run default_api:write_file',
      { Path: '/repo/f.ts', Content: 'single line' },
      { add: 1, del: 0 },
    ],
  ] as const)('computes +N/-0 stats for %s', (toolName, input, expected) => {
    expect(statsForToolCall(toolName, input)).toEqual(expected);
  });
});
