import { FileTypeIcon } from '@/components/ui/file-type-icon';
/**
 * ToolCallCard
 * ---------------------------------------------------------------------------
 * F-MSG-3: Foldable Tool Call card with chevron toggle.
 *
 * Collapsed: chevron-right + wrench emoji + ToolName(keyParam)
 * Expanded:  chevron-down  + full JSON input + tool_result output
 *            (Edit tools render DiffView instead of JSON — F-MSG-6)
 */

import {
  CHAT_COMPACT_CODE_CLASS,
  CHAT_CODE_SURFACE_CLASS,
  CHAT_CHEVRON_TRANSITION_CLASS,
  CHAT_FOCUS_CLASS,
  CHAT_COLOR_TRANSITION_CLASS,
} from './chatChrome';
import { useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn, basename } from '@/lib/utils';
import { shouldOpenTextLightboxForOrigin } from '@/lib/filePreview';
import { resolveToolFilePath } from '@/lib/localPathResolver';
import { useChatSessionFile } from './ChatSessionFileContext';
import { Collapse } from '@/components/ui/collapse';
import { Tip } from '@/components/ui/tooltip';
import { DiffView } from './DiffView';
import { TextLightbox } from './lazyPreviewLightboxes';
import {
  formatToolResultCompactionBytes,
  parseToolResultCompactionMarker,
} from '@cindy/maker-shared/tool-result-compaction';
import { normalizeAntigravityToolName } from '@cindy/maker-shared/tool-use-descriptor';

// text-lightbox F1: file read/write/edit tools get the preview entry chip-row.
// Bash/Grep/Glob/list_dir/ls etc. are explicitly out of scope.
const TEXT_LIGHTBOX_TOOLS = new Set([
  'Read',
  'Write',
  'Edit',
  'MultiEdit',
  'read',
  'write',
  'edit',
  'read_file',
  'view_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'write_file',
  'write_to_file',
  'create_file',
  'write_text_file',
  'fs/write_text_file',
]);

const SINGLE_DIFF_EDIT_TOOLS = new Set(['Edit', 'edit_file', 'replace_file_content']);

function pickNonEmptyString(
  inp: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  if (!inp) return undefined;
  for (const key of keys) {
    const val = inp[key];
    if (typeof val === 'string' && val.trim().length > 0) return val;
  }
  return undefined;
}

function pickStringOrUndefined(
  inp: Record<string, unknown> | null,
  keys: readonly string[],
): string | undefined {
  if (!inp) return undefined;
  for (const key of keys) {
    const val = inp[key];
    if (typeof val === 'string') return val;
  }
  return undefined;
}

/**
 * text-lightbox F1: extract the file path(s) from a tool input across Claude
 * (`file_path`), pi (`path`), and Antigravity (`Path` / `TargetFile` /
 * `AbsolutePath`). Returns the path verbatim as the model emitted it — may be
 * RELATIVE (resolved against the session workingDir at the click site via
 * resolveToolFilePath).
 */
function extractTextFilePaths(input: unknown): string[] {
  const inp =
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : null;
  const fp = pickNonEmptyString(inp, ['file_path', 'path', 'Path', 'TargetFile', 'AbsolutePath']);
  return fp ? [fp] : [];
}

interface ToolCallCardProps {
  toolName: string;
  toolInput: unknown;
  /** One-line summary like "Read(auth.ts)" */
  summary: string;
  /** tool_result content (string or structured) — undefined if result hasn't arrived yet */
  toolResult?: string;
}

/**
 * Tool name -> key param for the summary line (F5.5 mapping).
 */
const KEY_PARAM_MAP: Record<string, string[]> = {
  Read: ['file_path', 'path'],
  read: ['path', 'file_path'],
  read_file: ['Path', 'TargetFile', 'file_path', 'path'],
  view_file: ['AbsolutePath', 'Path', 'TargetFile', 'file_path', 'path'],
  Edit: ['file_path'],
  edit: ['path', 'file_path'],
  edit_file: ['Path', 'TargetFile', 'file_path', 'path'],
  replace_file_content: ['TargetFile', 'Path', 'file_path', 'path'],
  multi_replace_file_content: ['TargetFile', 'Path', 'file_path', 'path'],
  Write: ['file_path'],
  write: ['path', 'file_path'],
  write_file: ['Path', 'TargetFile', 'file_path', 'path'],
  write_to_file: ['TargetFile', 'Path', 'file_path', 'path'],
  create_file: ['Path', 'TargetFile', 'path', 'file_path'],
  write_text_file: ['path', 'Path', 'file_path'],
  'fs/write_text_file': ['path', 'Path', 'file_path'],
  Bash: ['command'],
  run_command: ['CommandLine', 'command'],
  Glob: ['pattern'],
  find_by_name: ['Pattern', 'pattern'],
  Grep: ['pattern'],
  grep_search: ['Query', 'Pattern', 'pattern'],
};

export function getToolSummary(toolName: string, input: unknown): string {
  const inp = input as Record<string, unknown> | null;
  if (!inp) return `${toolName}()`;

  const normalizedName = normalizeAntigravityToolName(toolName);
  const paramKeys = KEY_PARAM_MAP[normalizedName];
  if (paramKeys) {
    for (const key of paramKeys) {
      if (inp[key]) {
        const val = String(inp[key]);
        const display = val.length > 60 ? val.slice(0, 57) + '...' : val;
        return `${toolName}(${display})`;
      }
    }
  }

  return `${toolName}()`;
}

export function ToolCallCard({ toolName, toolInput, summary, toolResult }: ToolCallCardProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const compactedToolResult = parseToolResultCompactionMarker(toolResult);
  const displayedToolResult = compactedToolResult
    ? t('chat.toolResultCompacted', {
        size: formatToolResultCompactionBytes(compactedToolResult.originalBytes),
      })
    : toolResult;
  // 会话文件来源:remote 时文件 chip 点击走远程分流(取回缓存副本),不直打本机 fs。
  const fileCtx = useChatSessionFile();
  // text-lightbox F1/F3: open TextLightbox on chip click.
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  // text-lightbox F6: ref to the chip <button> currently driving the
  // lightbox, so close can return focus to it. Single ref is enough — only
  // one lightbox can be open at a time per card.
  const activeChipRef = useRef<HTMLButtonElement | null>(null);

  const normalizedToolName = normalizeAntigravityToolName(toolName);
  const inp =
    toolInput && typeof toolInput === 'object' && !Array.isArray(toolInput)
      ? (toolInput as Record<string, unknown>)
      : null;

  // text-lightbox F1/F2: collect previewable file paths for the chip-row.
  const previewablePaths = TEXT_LIGHTBOX_TOOLS.has(normalizedToolName)
    ? extractTextFilePaths(toolInput)
    : [];
  const rawStartLine = inp?.StartLine ?? inp?.offset;
  const previewInitialLine =
    typeof rawStartLine === 'number' && Number.isInteger(rawStartLine) && rawStartLine > 0
      ? rawStartLine
      : undefined;

  // Single-block Edit / edit_file / replace_file_content diff rendering
  const diffOldString = SINGLE_DIFF_EDIT_TOOLS.has(normalizedToolName)
    ? normalizedToolName === 'Edit'
      ? pickStringOrUndefined(inp, ['old_string'])
      : pickStringOrUndefined(inp, ['Target', 'TargetContent', 'old_string'])
    : undefined;
  const diffNewString = SINGLE_DIFF_EDIT_TOOLS.has(normalizedToolName)
    ? normalizedToolName === 'Edit'
      ? pickStringOrUndefined(inp, ['new_string'])
      : pickStringOrUndefined(inp, ['Replacement', 'ReplacementContent', 'new_string'])
    : undefined;
  const canRenderDiff = diffOldString !== undefined && diffNewString !== undefined;
  const diffFilePath = pickNonEmptyString(inp, [
    'file_path',
    'path',
    'Path',
    'TargetFile',
    'AbsolutePath',
  ]);

  return (
    <div className="flex w-full justify-start">
      <div
        className={cn(
          'rounded-xl border border-[var(--msg-tool-card-border)]',
          'bg-[var(--msg-tool-card-bg)]',
          'overflow-hidden',
          'max-w-full',
        )}
      >
        {/* Collapsed header — always visible */}
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={cn(
            'flex w-full items-center gap-2',
            'px-3.5 py-2.5',
            'cursor-pointer select-none',
            'hover:bg-[var(--msg-code-inline-bg)] focus-visible:ring-inset',
            CHAT_FOCUS_CLASS,
            CHAT_COLOR_TRANSITION_CLASS,
          )}
        >
          <ChevronRight
            size={14}
            className={cn(
              'shrink-0 text-[var(--msg-tool-card-chevron)]',
              CHAT_CHEVRON_TRANSITION_CLASS,
              expanded && 'rotate-90',
            )}
          />
          <span className="text-13 leading-normal">🔧</span>
          <span
            className={cn(
              'font-mono text-13 leading-normal',
              'text-[var(--msg-tool-card-text)]',
              'truncate',
            )}
          >
            {summary}
          </span>
        </button>

        {/* Expanded content */}
        <Collapse open={expanded}>
          <div className="border-t border-[var(--msg-tool-card-border)] px-3.5 py-2.5">
            {/* text-lightbox F1/F2: Chip-Row preview entry — only for the 4
                supported tools. Click → open TextLightbox. */}
            {previewablePaths.length > 0 && (
              <div className="mb-3 flex flex-wrap items-center gap-1.5">
                {previewablePaths.map((p, idx) => (
                  <Tip key={`prev-${idx}-${p}`} text={p} mono>
                    <button
                      type="button"
                      onClick={async (e) => {
                        e.stopPropagation();
                        const btn = e.currentTarget;
                        // 模型可能给相对 file_path(见 AgentActionRow onActivate
                        // 注释)—— 先按会话 workingDir 补成绝对路径再预览。
                        const abs = resolveToolFilePath(p, fileCtx.workingDir);
                        if (!(await shouldOpenTextLightboxForOrigin(fileCtx, abs))) return;
                        // F6 focus return: stash the clicked chip so the
                        // lightbox can restore focus on close.
                        activeChipRef.current = btn;
                        setPreviewPath(abs);
                      }}
                      className={cn(
                        'inline-flex items-center gap-1.5',
                        'h-7 px-2.5 py-1.5',
                        'rounded-full',
                        'bg-[var(--msg-tool-card-bg)]',
                        'border border-[var(--msg-tool-card-border)]',
                        'text-13 font-medium',
                        'text-[var(--msg-tool-card-text)]',
                        'hover:bg-[var(--msg-code-inline-bg)]',
                        'max-w-[280px]',
                        CHAT_FOCUS_CLASS,
                        CHAT_COLOR_TRANSITION_CLASS,
                        'cursor-pointer',
                      )}
                    >
                      <FileTypeIcon name={p} size={14} className="shrink-0 text-[var(--msg-tool-card-chevron)]" />
                      <span className="truncate">{basename(p)}</span>
                    </button>
                  </Tip>
                ))}
              </div>
            )}
            {/* Input section */}
            {canRenderDiff ? (
              <div className="mb-3">
                <div className="mb-1 text-xs font-medium text-[var(--msg-tool-card-chevron)]">
                  Diff
                </div>
                <DiffView
                  oldString={diffOldString}
                  newString={diffNewString}
                />
                {diffFilePath && (
                  <div className="mt-1 font-mono text-xs text-[var(--msg-tool-card-chevron)] select-text">
                    {diffFilePath}
                  </div>
                )}
              </div>
            ) : (
              <div className="mb-3">
                <div className="mb-1 text-xs font-medium text-[var(--msg-tool-card-chevron)]">
                  Input
                </div>
                <pre
                  className={cn(
                    CHAT_CODE_SURFACE_CLASS,
                    CHAT_COMPACT_CODE_CLASS,
                    'overflow-x-auto p-3',
                    'text-[var(--msg-tool-card-text)]',
                    // App-shell sets user-select:none globally (globals.css L12).
                    // Mirror message-bubble / TextLightbox by opting tool-card
                    // input/result content back into selectable text so users
                    // can copy commands, file paths, JSON snippets, etc.
                    'select-text',
                  )}
                >
                  {JSON.stringify(toolInput, null, 2)}
                </pre>
              </div>
            )}

            {/* Result section */}
            {displayedToolResult && (
              <div>
                <div className="mb-1 text-xs font-medium text-[var(--msg-tool-card-chevron)]">
                  Result
                </div>
                <pre
                  className={cn(
                    CHAT_CODE_SURFACE_CLASS,
                    CHAT_COMPACT_CODE_CLASS,
                    'overflow-x-auto p-3',
                    'text-[var(--msg-tool-card-text)]',
                    'max-h-[300px] overflow-y-auto',
                    'select-text',
                  )}
                >
                  {displayedToolResult}
                </pre>
              </div>
            )}
          </div>
        </Collapse>
      </div>
      {/* text-lightbox F3/F6 — Lightbox is mounted via Portal so its position
          is independent of the card's transform/overflow. */}
      {previewPath && (
        <TextLightbox
          filePath={previewPath}
          fileName={basename(previewPath)}
          initialLine={previewInitialLine}
          triggerRef={activeChipRef}
          onClose={() => setPreviewPath(null)}
        />
      )}
    </div>
  );
}
