// @vitest-environment jsdom
/**
 * AntigravityFilePreviewAndDiff.test.tsx
 * ---------------------------------------------------------------------------
 * End-to-end component tests for Antigravity file tool parity in AgentActionRow
 * and ToolCallCard:
 *   1. `read_file` / `view_file` (plus `Run read_file` / `default_api:read_file`
 *      and MCP gateway-wrapped forms) open `FilePreviewLightboxHost` (`kind: 'document'`)
 *      or standalone `TextLightbox` (passing `StartLine` as `initialLine`) /
 *      `ImageLightbox` for images — never expanding inline KV boxes.
 *   2. `list_dir` stays inline-expandable (directory target, not a document).
 *   3. `edit_file`, `replace_file_content`, `multi_replace_file_content` (with
 *      `DIFF_MAX_SEGMENTS` `copyDiffs` / `omittedDiffCount`), and `write_file` /
 *      `write_to_file` / `create_file` / `write_text_file` / `fs/write_text_file`
 *      render `+N/-N` stats on the row and open the shared diff lightbox.
 *   4. `ToolCallCard` unwraps Antigravity tool names for file preview chips
 *      (`Path` / `TargetFile` / `AbsolutePath`) and renders `<DiffView>` for
 *      `edit_file` (`Target`/`Replacement`) and `replace_file_content`.
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { AgentActionRow } from '@/components/chat/AgentActionRow';
import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import {
  FilePreviewLightboxProvider,
  type FilePreviewRequest,
} from '@/components/chat/FilePreviewLightboxHost';
import { ToolCallCard, getToolSummary } from '@/components/chat/ToolCallCard';
import { DIFF_MAX_SEGMENTS } from '@/lib/agent-actions/diffStats';
import type { ChatMessage } from '@/lib/makerChatStore';
import { LOCAL_FILE_ORIGIN } from '@/lib/sessionFileOrigin';

const capturedTextLightboxProps = vi.hoisted(() => ({
  latest: null as Record<string, unknown> | null,
}));
const capturedImageLightboxProps = vi.hoisted(() => ({
  latest: null as Record<string, unknown> | null,
}));
const capturedPayloadLightboxProps = vi.hoisted(() => ({
  latest: null as { payload: unknown } | null,
}));

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => [],
}));

vi.mock('@/components/chat/useFileChipContextMenu', () => ({
  useFileChipContextMenu: () => ({
    menu: null,
    onContextMenu: () => {},
    onActivate: (_event: unknown, openDefault: () => void) => openDefault(),
    openAt: vi.fn(),
  }),
}));

vi.mock('@/components/chat/lazyPreviewLightboxes', () => ({
  TextLightbox: (props: Record<string, unknown>) => {
    capturedTextLightboxProps.latest = props;
    return (
      <div
        data-testid="mock-text-lightbox"
        data-file-path={String(props.filePath ?? '')}
        data-initial-line={props.initialLine !== undefined ? String(props.initialLine) : ''}
      />
    );
  },
}));

vi.mock('@/components/chat/ImageLightbox', () => ({
  ImageLightbox: (props: Record<string, unknown>) => {
    capturedImageLightboxProps.latest = props;
    return <div data-testid="mock-image-lightbox" data-src={String(props.src ?? '')} />;
  },
}));

vi.mock('@/components/chat/ToolPayloadLightbox', () => ({
  ToolPayloadLightbox: (props: { payload: unknown }) => {
    capturedPayloadLightboxProps.latest = props;
    return <div data-testid="mock-payload-lightbox">{JSON.stringify(props.payload)}</div>;
  },
}));

const mkTool = (id: string, toolName: string, toolInput: unknown): ChatMessage => ({
  clientId: id,
  role: 'tool_use',
  content: '',
  toolUseId: `tu-${id}`,
  toolName,
  toolInput,
});

beforeEach(() => {
  capturedTextLightboxProps.latest = null;
  capturedImageLightboxProps.latest = null;
  capturedPayloadLightboxProps.latest = null;
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('AgentActionRow — Antigravity file preview & diff parity', () => {
  it.each([
    ['read_file', { Path: 'docs/README.zh-CN.md', StartLine: 25 }],
    ['Run read_file', { Path: 'docs/README.zh-CN.md' }],
    ['default_api:read_file', { Path: 'docs/README.zh-CN.md' }],
    ['view_file', { AbsolutePath: '/repo/docs/README.zh-CN.md', StartLine: 10 }],
  ] as const)(
    'opens document preview via FilePreviewLightboxHost instead of inline KV inspector for %s',
    async (toolName, toolInput) => {
      render(
        <ChatSessionFileProvider
          value={{ sessionId: 'sess-1', workingDir: '/repo', origin: LOCAL_FILE_ORIGIN }}
        >
          <FilePreviewLightboxProvider>
            <AgentActionRow
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              message={mkTool('r1', toolName, toolInput)}
              toolResult="1: # Title"
            />
          </FilePreviewLightboxProvider>
        </ChatSessionFileProvider>,
      );

      const row = screen.getByRole('button');
      // File path tools do not set aria-expanded (inline expand is false).
      expect(row.getAttribute('aria-expanded')).toBeNull();
      expect(screen.getByText('README.zh-CN.md')).toBeTruthy();

      fireEvent.click(row);
      await waitFor(() => expect(screen.getByTestId('mock-text-lightbox')).toBeTruthy());
      expect(screen.getByTestId('mock-text-lightbox').getAttribute('data-file-path')).toBe(
        '/repo/docs/README.zh-CN.md',
      );
      expect(document.querySelector('[data-agent-action-kv-inspector="true"]')).toBeNull();
    },
  );

  it('passes StartLine as initialLine to standalone TextLightbox and opens ImageLightbox for image paths', async () => {
    const { unmount } = render(
      <ChatSessionFileProvider
        value={{ sessionId: 'sess-1', workingDir: '/repo', origin: LOCAL_FILE_ORIGIN }}
      >
        <AgentActionRow
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          message={mkTool('r-line', 'Run default_api:read_file', {
            Path: '/repo/src/main.ts',
            StartLine: 42,
          })}
        />
      </ChatSessionFileProvider>,
    );

    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(screen.getByTestId('mock-text-lightbox')).toBeTruthy());
    expect(screen.getByTestId('mock-text-lightbox').getAttribute('data-initial-line')).toBe('42');
    unmount();

    render(
      <ChatSessionFileProvider
        value={{ sessionId: 'sess-1', workingDir: '/repo', origin: LOCAL_FILE_ORIGIN }}
      >
        <AgentActionRow
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          message={mkTool('r-img', 'read_file', { Path: '/repo/assets/banner.png' })}
        />
      </ChatSessionFileProvider>,
    );

    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(screen.getByTestId('mock-image-lightbox')).toBeTruthy());
    expect(screen.getByTestId('mock-image-lightbox').getAttribute('data-src')).toContain(
      'banner.png',
    );
  });

  it('keeps list_dir out of FILE_PATH_TOOLS so clicking expands inline instead of opening TextLightbox', () => {
    const { container } = render(
      <AgentActionRow
        pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        message={mkTool('ls-dir', 'list_dir', { DirectoryPath: '/repo/src' })}
        toolResult="index.ts\nutils.ts"
      />,
    );

    const row = screen.getByRole('button');
    expect(row.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(row);
    expect(row.getAttribute('aria-expanded')).toBe('true');
    expect(container.querySelector('[data-agent-action-kv-inspector="true"]')).toBeTruthy();
    expect(screen.queryByTestId('mock-text-lightbox')).toBeNull();
  });

  it('renders +N/-N and opens diff lightbox for edit_file, replace_file_content, and ACP-wrapped edit_file', () => {
    const { unmount } = render(
      <FilePreviewLightboxProvider>
        <AgentActionRow
          pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
          message={mkTool('ed-1', 'Run edit_file', {
            Path: '/repo/src/feature.ts',
            Target: 'const oldVal = 1;',
            Replacement: 'const newVal = 2;\nconst extra = 3;',
          })}
        />
      </FilePreviewLightboxProvider>,
    );

    expect(screen.getByText('feature.ts')).toBeTruthy();
    expect(screen.getByText('+2')).toBeTruthy();
    expect(screen.getByText('-1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button'));
    const payload = capturedPayloadLightboxProps.latest?.payload as {
      kind: string;
      files: Array<{ filePath: string; diffs: Array<{ oldString: string; newString: string }> }>;
    };
    expect(payload.kind).toBe('diff');
    expect(payload.files[0].filePath).toBe('/repo/src/feature.ts');
    expect(payload.files[0].diffs[0].oldString).toBe('const oldVal = 1;');
    expect(payload.files[0].diffs[0].newString).toBe('const newVal = 2;\nconst extra = 3;');
    unmount();

    render(
      <AgentActionRow
        pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        message={mkTool('ed-2', 'replace_file_content', {
          TargetFile: '/repo/src/other.ts',
          TargetContent: 'alpha\nbeta\n',
          ReplacementContent: 'alpha\n',
        })}
      />,
    );

    expect(screen.getByText('other.ts')).toBeTruthy();
    expect(screen.getByText('+0')).toBeTruthy();
    expect(screen.getByText('-1')).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    expect(screen.getByTestId('mock-payload-lightbox').textContent).toContain(
      '"filePath":"/repo/src/other.ts"',
    );
  });

  it('supports multi_replace_file_content ReplacementChunks and caps segments with copyDiffs / omittedDiffCount', () => {
    const { unmount } = render(
      <AgentActionRow
        pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        message={mkTool('multi-1', 'multi_replace_file_content', {
          TargetFile: '/repo/src/multi.ts',
          ReplacementChunks: [
            { TargetContent: 'one', ReplacementContent: 'ONE' },
            { TargetContent: 'two', ReplacementContent: 'TWO\nTHREE' },
          ],
        })}
      />,
    );

    expect(screen.getByText('+3')).toBeTruthy();
    expect(screen.getByText('-2')).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    const normalPayload = capturedPayloadLightboxProps.latest?.payload as FilePreviewRequest['kind'] extends never
      ? never
      : {
          files: Array<{
            diffs: Array<{ oldString: string; newString: string }>;
            omittedDiffCount?: number;
          }>;
        };
    expect(normalPayload.files[0].diffs).toHaveLength(2);
    expect(normalPayload.files[0].omittedDiffCount).toBeUndefined();
    unmount();

    const manyChunks = Array.from({ length: DIFF_MAX_SEGMENTS + 3 }, (_, idx) => ({
      TargetContent: `before-${idx}`,
      ReplacementContent: `after-${idx}`,
    }));
    render(
      <AgentActionRow
        pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        message={mkTool('multi-cap', 'multi_replace_file_content', {
          TargetFile: '/repo/src/huge.ts',
          ReplacementChunks: manyChunks,
        })}
      />,
    );

    fireEvent.click(screen.getByRole('button'));
    const cappedPayload = capturedPayloadLightboxProps.latest?.payload as {
      files: Array<{
        diffs: unknown[];
        copyDiffs?: unknown[];
        omittedDiffCount?: number;
      }>;
    };
    expect(cappedPayload.files[0].diffs).toHaveLength(DIFF_MAX_SEGMENTS);
    expect(cappedPayload.files[0].copyDiffs).toHaveLength(DIFF_MAX_SEGMENTS + 3);
    expect(cappedPayload.files[0].omittedDiffCount).toBe(3);
  });

  it.each([
    ['write_file', { Path: '/repo/out/a.ts', Content: 'export const a = 1;\nexport const b = 2;' }],
    ['write_to_file', { TargetFile: '/repo/out/b.ts', CodeContent: 'line1\nline2' }],
    ['create_file', { Path: '/repo/out/c.ts', Text: 'line1\nline2' }],
    ['write_text_file', { path: '/repo/out/d.ts', content: 'line1\nline2' }],
    ['fs/write_text_file', { path: '/repo/out/e.ts', content: 'line1\nline2' }],
    ['default_api:write_file', { Path: '/repo/out/f.ts', Content: 'line1\nline2' }],
  ] as const)('renders +N/-0 and opens diff lightbox for %s', (toolName, toolInput) => {
    render(
      <AgentActionRow
        pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
        message={mkTool(`wr-${toolName}`, toolName, toolInput)}
      />,
    );

    expect(screen.getByText('+2')).toBeTruthy();
    expect(screen.getByText('-0')).toBeTruthy();
    fireEvent.click(screen.getByRole('button'));
    const payload = capturedPayloadLightboxProps.latest?.payload as {
      kind: string;
      files: Array<{ diffs: Array<{ oldString: string; newString: string }> }>;
    };
    expect(payload.kind).toBe('diff');
    expect(payload.files[0].diffs[0].oldString).toBe('');
    expect(payload.files[0].diffs[0].newString).toContain('\n');
    cleanup();
  });
});

describe('ToolCallCard — Antigravity file chip & diff rendering', () => {
  it('formats getToolSummary for Antigravity tools and unwraps ACP titles for file preview chip', async () => {
    expect(getToolSummary('read_file', { Path: 'src/index.ts' })).toBe('read_file(src/index.ts)');
    expect(getToolSummary('Run edit_file', { Path: 'src/index.ts' })).toBe(
      'Run edit_file(src/index.ts)',
    );

    render(
      <ChatSessionFileProvider
        value={{ sessionId: 'sess-tc', workingDir: '/repo', origin: LOCAL_FILE_ORIGIN }}
      >
        <ToolCallCard
          toolName="Run read_file"
          toolInput={{ Path: 'src/index.ts', StartLine: 15 }}
          summary="Run read_file(src/index.ts)"
        />
      </ChatSessionFileProvider>,
    );

    // Expand card header (Collapse removes aria-hidden on animation frame)
    fireEvent.click(screen.getByRole('button', { name: /Run read_file/ }));
    const chip = await screen.findByRole('button', { name: 'index.ts' });
    fireEvent.click(chip);

    await waitFor(() => expect(screen.getByTestId('mock-text-lightbox')).toBeTruthy());
    expect(screen.getByTestId('mock-text-lightbox').getAttribute('data-file-path')).toBe(
      '/repo/src/index.ts',
    );
    expect(screen.getByTestId('mock-text-lightbox').getAttribute('data-initial-line')).toBe('15');
  });

  it('renders DiffView and target file path for edit_file (Target/Replacement)', async () => {
    render(
      <ChatSessionFileProvider
        value={{ sessionId: 'sess-tc', workingDir: '/repo', origin: LOCAL_FILE_ORIGIN }}
      >
        <ToolCallCard
          toolName="default_api:edit_file"
          toolInput={{
            Path: '/repo/src/component.tsx',
            Target: 'const before = false;',
            Replacement: 'const after = true;',
          }}
          summary="edit_file(/repo/src/component.tsx)"
        />
      </ChatSessionFileProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /edit_file/ }));
    expect(await screen.findByRole('button', { name: 'component.tsx' })).toBeTruthy();
    expect(screen.getByText('Diff')).toBeTruthy();
    expect(screen.getByText('const before = false;')).toBeTruthy();
    expect(screen.getByText('const after = true;')).toBeTruthy();
    expect(screen.getByText('/repo/src/component.tsx')).toBeTruthy();
  });

  it('renders swarm_wait without duplicate #N+ detail and expands post_message with GFM Markdown + extra KV fields', () => {
    const waitMsg = mkTool('c-swarm-wait', 'swarm_wait', { since: 41 });
    const postMsg = mkTool('c-swarm-post', 'post_message', {
      channel: 'main',
      text: '@skeptic 请执行 **Round 1** `tree-round1.json` 联合盲测',
    });

    const { container } = render(
      <ChatSessionFileProvider
        value={{ sessionId: 'sess-swarm', workingDir: '/repo', origin: LOCAL_FILE_ORIGIN }}
      >
        <div>
          <AgentActionRow pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} message={waitMsg} />
          <AgentActionRow pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} message={postMsg} />
        </div>
      </ChatSessionFileProvider>,
    );

    // 1. `swarm_wait` shows `#41+` once in `swarm wait · #41+` and never repeats `#41+` as a separate detail span.
    const waitRow = container.querySelector('[data-message-client-id="c-swarm-wait"]')!;
    expect(waitRow.textContent).toContain('swarm wait · #41+');
    expect(waitRow.textContent?.match(/#41\+/g)).toHaveLength(1);

    // 2. `post_message` shows `@skeptic` + `#main` in header and expands GFM Markdown (`<strong>` + `<code>`) + `channel` KV without repeating `text`.
    const postRowBtn = container.querySelector<HTMLButtonElement>(
      '[data-message-client-id="c-swarm-post"] button',
    )!;
    expect(postRowBtn.textContent).toContain('post message · #main · @skeptic');
    expect(postRowBtn.textContent).toContain('请执行 Round 1 tree-round1.json 联合盲测');

    fireEvent.click(postRowBtn);
    const mdBody = container.querySelector('[data-collab-markdown-body="true"]');
    expect(mdBody).not.toBeNull();
    expect(mdBody?.querySelector('strong')?.textContent).toBe('Round 1');
    expect(mdBody?.querySelector('code')?.textContent).toBe('tree-round1.json');
    const kvInspector = container.querySelector('[data-agent-action-kv-inspector="true"]');
    expect(kvInspector?.textContent).toContain('channel');
    expect(kvInspector?.textContent).not.toContain('@skeptic');
  });
});
