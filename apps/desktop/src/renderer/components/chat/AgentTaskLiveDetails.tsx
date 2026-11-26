import type { TFunction } from 'i18next';
import { Check, Copy } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type UIEvent,
} from 'react';
import { useTranslation } from 'react-i18next';

import { CHAT_FOCUS_CLASS } from '@/components/chat/chatChrome';
import { Tip } from '@/components/ui/tooltip';
import { readBackgroundTaskOutputTailFor } from '@/lib/makerTransport';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';
import { cn } from '@/lib/utils';

import type { BackgroundTaskOutputTailResult } from '../../../shared/backgroundTaskOutput';

/** 运行中每秒刷新一次运行时长。 */
const ELAPSED_TICK_MS = 1000;
/** 展开区在任务运行中轮询输出文件的默认间隔(2s)。 */
export const OUTPUT_TAIL_POLL_MS = 2000;
/** 输出文件超过 128KB 时降频至 5s(对齐 Claude Desktop `EN`)。 */
export const OUTPUT_TAIL_POLL_MEDIUM_MS = 5000;
/** 输出文件超过 500KB 时降频至 10s(对齐 Claude Desktop `EN`)。 */
export const OUTPUT_TAIL_POLL_LARGE_MS = 10_000;
export const OUTPUT_TAIL_MEDIUM_BYTES = 131_072;
export const OUTPUT_TAIL_LARGE_BYTES = 512_000;
const OUTPUT_TAIL_ERROR_BASE_MS = 10_000;
const OUTPUT_TAIL_ERROR_MAX_MS = 60_000;
/** 展开区默认最多显示的输出行数(纯函数默认上限保持兼容)。 */
export const OUTPUT_TAIL_MAX_LINES = 12;
/** 实时滚动容器保留的尾部行数上限。 */
const OUTPUT_SCROLL_VIEW_MAX_LINES = 80;
const AUTO_SCROLL_BOTTOM_THRESHOLD_PX = 16;

/** 运行时长折算小时、天后保留分钟,低位补零以保持计时宽度稳定。 */
export function formatTaskElapsed(ms: number, t?: TFunction): string {
  return formatSessionDuration(Math.floor(ms / 1000) * 1000, t, {
    minimumSeconds: 0,
    alwaysShowRemainder: true,
    padRemainder: true,
  });
}

export function parseTaskTimestamp(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * 自适应轮询间隔计算(对齐 Claude Desktop `EN`):
 * - 错误指数退避: min(10000 * 2^(n-1), 60000)
 * - > 500KB: 10000ms
 * - > 128KB: 5000ms
 * - 默认: 2000ms
 */
export function computeOutputPollDelayMs(input: {
  byteSize?: number;
  errorCount: number;
}): number {
  if (input.errorCount > 0) {
    return Math.min(
      OUTPUT_TAIL_ERROR_BASE_MS * Math.pow(2, input.errorCount - 1),
      OUTPUT_TAIL_ERROR_MAX_MS,
    );
  }
  if (typeof input.byteSize === 'number' && input.byteSize > OUTPUT_TAIL_LARGE_BYTES) {
    return OUTPUT_TAIL_POLL_LARGE_MS;
  }
  if (typeof input.byteSize === 'number' && input.byteSize > OUTPUT_TAIL_MEDIUM_BYTES) {
    return OUTPUT_TAIL_POLL_MEDIUM_MS;
  }
  return OUTPUT_TAIL_POLL_MS;
}

const EXIT_CODE_PATTERNS: readonly RegExp[] = [
  /Command exited with code\s+(-?\d+)/i,
  /\bExit code:?\s+(-?\d+)/i,
  /\bExited with (?:code|status)\s+(-?\d+)/i,
  /\[exit(?:\s+code)?\s+(-?\d+)\]/i,
];

/** 从终态命令结果文本中解析退出码(无显式退出码时返回 undefined)。 */
export function parseCommandExitCode(text: string | undefined): number | undefined {
  if (!text) return undefined;
  for (const pattern of EXIT_CODE_PATTERNS) {
    const match = pattern.exec(text);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isInteger(parsed)) return parsed;
    }
  }
  return undefined;
}

const LOCAL_HOST_PORT_RE =
  /(?:https?:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{2,5})\b/gi;
const COMMAND_PORT_FLAG_RE = /(?:--port(?:\s+|=)|-p\s+|\bPORT=)(\d{2,5})\b/i;

function isValidPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * 从输出尾部或启动命令中提取本地开发服务器端口(优先取最新输出中的 localhost/127.0.0.1 端口)。
 */
export function detectLocalServerPort(
  ...sources: ReadonlyArray<string | undefined>
): number | undefined {
  for (const source of sources) {
    if (!source) continue;
    let lastPort: number | undefined;
    LOCAL_HOST_PORT_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = LOCAL_HOST_PORT_RE.exec(source)) !== null) {
      const candidate = Number(match[1]);
      if (isValidPort(candidate)) lastPort = candidate;
    }
    if (lastPort !== undefined) return lastPort;
  }
  for (const source of sources) {
    if (!source) continue;
    const flagMatch = COMMAND_PORT_FLAG_RE.exec(source);
    if (flagMatch) {
      const candidate = Number(flagMatch[1]);
      if (isValidPort(candidate)) return candidate;
    }
  }
  return undefined;
}

/** enabled 时每 intervalMs 返回一次新的 Date.now();关闭时停在最后一次的值。 */
export function useNowTicker(enabled: boolean, intervalMs = ELAPSED_TICK_MS): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(id);
  }, [enabled, intervalMs]);
  return now;
}

/**
 * 运行中任务的实时运行时长。单独成组件,每秒 tick 只重渲染这一小段文字,
 * 不带动整张任务卡。
 */
export function RunningElapsed({ startedAtMs }: { startedAtMs: number }) {
  const { t } = useTranslation();
  const now = useNowTicker(true);
  return (
    <span data-agent-task-elapsed="running" className="tabular-nums">
      {t('chat.agentTask.runningFor', { duration: formatTaskElapsed(now - startedAtMs, t) })}
    </span>
  );
}

/**
 * 去掉终端控制序列并按回车折叠进度条式覆盖输出,取最后若干行。
 * `\r` 覆盖写(进度条)只保留最后一次写入的内容。
 */
export function tailOutputLines(text: string, maxLines = OUTPUT_TAIL_MAX_LINES): string[] {
  const withoutAnsi = text.replace(
    // eslint-disable-next-line no-control-regex
    /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g,
    '',
  );
  const lines = withoutAnsi.split('\n').map((line) => {
    const segments = line.split('\r').filter((segment) => segment.length > 0);
    return segments.length > 0 ? segments[segments.length - 1] : '';
  });
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.slice(-maxLines);
}

export interface BackgroundTaskOutputTailSnapshot {
  result: BackgroundTaskOutputTailResult & { byteSize?: number };
  /** 本机收到该结果的时间;与结果里读取端算出的 ageMs 相加得到当前距最后写入的时长。 */
  receivedAtMs: number;
}

/**
 * 自适应轮询运行中后台命令的输出尾部(对齐 Claude Desktop `EN`):
 * - enabled 时立即读一次,按文件大小(2s / 5s / 10s)或错误退避(10s..60s)调度下次读取;
 * - enabled 变为 false(例如任务进入终态)时立即停止轮询,并保留同一任务的最后快照!
 */
export function useBackgroundTaskOutputTail(
  sessionId: string | undefined,
  taskId: string | undefined,
  enabled: boolean,
): BackgroundTaskOutputTailSnapshot | undefined {
  const identityKey = `${sessionId ?? ''}\0${taskId ?? ''}`;
  const [state, setState] = useState<{
    key: string;
    snapshot: BackgroundTaskOutputTailSnapshot | undefined;
  }>({ key: identityKey, snapshot: undefined });

  useEffect(() => {
    if (!enabled || !sessionId || !taskId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let errorCount = 0;

    const scheduleNext = (delayMs: number) => {
      if (disposed) return;
      timer = setTimeout(() => {
        void poll();
      }, delayMs);
    };

    const poll = async () => {
      try {
        const next = (await readBackgroundTaskOutputTailFor(
          sessionId,
          taskId,
        )) as BackgroundTaskOutputTailResult & { byteSize?: number };
        if (disposed) return;
        if (next.ok) {
          errorCount = 0;
          const byteSize = next.byteSize ?? next.size;
          setState({
            key: identityKey,
            snapshot: { result: next, receivedAtMs: Date.now() },
          });
          scheduleNext(computeOutputPollDelayMs({ byteSize, errorCount: 0 }));
          return;
        }
        if (next.reason === 'not_found') {
          errorCount = 0;
          scheduleNext(OUTPUT_TAIL_POLL_MS);
        } else {
          errorCount += 1;
          scheduleNext(computeOutputPollDelayMs({ errorCount }));
        }
      } catch {
        if (disposed) return;
        errorCount += 1;
        scheduleNext(computeOutputPollDelayMs({ errorCount }));
      }
    };

    void poll();
    return () => {
      disposed = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [enabled, identityKey, sessionId, taskId]);

  return state.key === identityKey ? state.snapshot : undefined;
}

/**
 * 命令展示框(对齐 Claude Desktop `UN` / `__`):
 * - `<pre dir="ltr">` + 不可选中的 `$ ` 提示符前缀;
 * - 长命令(> 300 字符或 > 8 行)限制 `max-h-28 overflow-y-auto`;
 * - 悬浮显现 `h-7 w-7 rounded-full` 复制按钮(仅复制纯命令文本)。
 */
export function CommandPromptBox({
  command,
  className,
}: {
  command: string;
  className?: string;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (copyResetTimerRef.current !== null) clearTimeout(copyResetTimerRef.current);
    },
    [],
  );

  const isBoundedScroll = useMemo(
    () => command.length > 300 || command.split(/\r?\n/).length > 8,
    [command],
  );

  const handleCopy = useCallback(
    (e: MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      void navigator.clipboard?.writeText(command).then(
        () => {
          setCopied(true);
          if (copyResetTimerRef.current !== null) clearTimeout(copyResetTimerRef.current);
          copyResetTimerRef.current = setTimeout(() => setCopied(false), 1500);
        },
        () => {},
      );
    },
    [command],
  );

  const tipLabel = copied ? t('chat.mermaid.copied') : t('chat.mermaid.copy');

  return (
    <div className={cn('group/cmd relative', className)}>
      <pre
        dir="ltr"
        data-command-prompt-box="true"
        className={cn(
          'whitespace-pre-wrap break-all rounded-lg border border-[var(--msg-code-block-border)] bg-[var(--msg-code-block-bg)] px-2.5 py-1.5 pr-9 font-mono text-12 leading-[1.45] text-[var(--text-primary)]',
          isBoundedScroll && 'max-h-28 overflow-y-auto',
        )}
      >
        <span className="select-none text-[var(--text-tertiary)]">$&nbsp;</span>
        {command}
      </pre>
      <Tip text={tipLabel} side="top">
        <button
          type="button"
          onClick={handleCopy}
          aria-label={tipLabel}
          data-command-copy-button="true"
          className={cn(
            'absolute right-1 top-1 inline-flex h-7 w-7 items-center justify-center rounded-full bg-[var(--surface-elevated)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]',
            'opacity-0 group-hover/cmd:opacity-100 focus-visible:opacity-100',
            copied && 'opacity-100 text-[var(--text-primary)]',
            'transition-[color,background-color,opacity] duration-[var(--motion-fast)] ease-[var(--motion-ease-out)] motion-reduce:transition-none',
            CHAT_FOCUS_CLASS,
          )}
        >
          {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        </button>
      </Tip>
    </div>
  );
}

function hasActiveSelectionInside(container: HTMLElement): boolean {
  if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false;
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.anchorNode) return false;
  return container.contains(sel.anchorNode);
}

/**
 * 终端输出滚动框(对齐 Claude Desktop `HN`):
 * - `onScroll` 追踪是否贴底(`scrollHeight - scrollTop - clientHeight < 16`);
 * - 新输出到达时仅在贴底且用户未在 `<pre>` 内划选文本时自动滚到底部;
 * - `truncated === true` 时显示轻量截断提示。
 */
export function TerminalOutputBox({
  text,
  truncated,
  maxHeightClass = 'max-h-60',
}: {
  text: string;
  truncated?: boolean;
  maxHeightClass?: string;
}) {
  const { t } = useTranslation();
  const preRef = useRef<HTMLPreElement | null>(null);
  const pinnedToBottomRef = useRef(true);

  const handleScroll = useCallback((e: UIEvent<HTMLPreElement>) => {
    const el = e.currentTarget;
    pinnedToBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < AUTO_SCROLL_BOTTOM_THRESHOLD_PX;
  }, []);

  useLayoutEffect(() => {
    const el = preRef.current;
    if (!el || !pinnedToBottomRef.current) return;
    if (hasActiveSelectionInside(el)) return;
    el.scrollTop = el.scrollHeight;
  }, [text]);

  return (
    <div>
      {truncated && (
        <span
          data-output-truncated="true"
          className="mb-0.5 block text-11 leading-[1.33] text-[var(--text-tertiary)]"
        >
          {t('scheduler.runs.preRun.truncated')}
        </span>
      )}
      <pre
        ref={preRef}
        dir="ltr"
        onScroll={handleScroll}
        className={cn(
          maxHeightClass,
          'overflow-y-auto whitespace-pre-wrap break-all rounded-lg border border-[var(--msg-code-block-border)] bg-[var(--msg-code-block-bg)] px-2.5 py-1.5 font-mono text-12 leading-[1.45] text-[var(--text-secondary)]',
        )}
      >
        {text}
      </pre>
    </div>
  );
}

export interface BackgroundCommandDetailsProps {
  sessionId?: string;
  command?: string;
  startedAtMs?: number;
  taskId?: string;
  running: boolean;
  /** 展开区可见时才读取输出,收起即停止轮询。 */
  expanded: boolean;
  /** 终态结果文本(用于解析退出码与端口)。 */
  resultText?: string;
  /** 右栏内联手风琴在历史/终态且无实时快照时的回退输出。 */
  fallbackOutput?: string;
  /** 内联手风琴紧凑模式(`max-h-[200px]`)。 */
  compact?: boolean;
}

/**
 * 后台命令展开区:带 `$ ` 前缀与复制按钮的命令块、开始时间/退出码/`localhost:{port}` 元数据,
 * 以及自适应轮询 + 划选锁定自动贴底的终端输出尾部。运行结束后停止轮询并保留已拉取的终态输出快照。
 */
export function BackgroundCommandDetails({
  sessionId,
  command,
  startedAtMs,
  taskId,
  running,
  expanded,
  resultText,
  fallbackOutput,
  compact = false,
}: BackgroundCommandDetailsProps) {
  const { t } = useTranslation();
  const live = expanded && running;
  const snapshot = useBackgroundTaskOutputTail(sessionId, taskId, live);
  const tail = snapshot?.result;
  const now = useNowTicker(live);

  const lines = useMemo(() => {
    if (tail?.ok) return tailOutputLines(tail.text, OUTPUT_SCROLL_VIEW_MAX_LINES);
    if (!running && fallbackOutput) {
      return tailOutputLines(fallbackOutput, OUTPUT_SCROLL_VIEW_MAX_LINES);
    }
    return [];
  }, [fallbackOutput, running, tail]);

  const startedAtLabel =
    startedAtMs !== undefined
      ? new Date(startedAtMs).toLocaleTimeString(undefined, {
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })
      : undefined;

  const detectedPort = useMemo(
    () =>
      detectLocalServerPort(
        tail?.ok ? tail.text : undefined,
        resultText,
        fallbackOutput,
        command,
      ),
    [command, fallbackOutput, resultText, tail],
  );

  const exitCode = useMemo(
    () =>
      !running
        ? parseCommandExitCode(resultText ?? fallbackOutput ?? (tail?.ok ? tail.text : undefined))
        : undefined,
    [fallbackOutput, resultText, running, tail],
  );

  const hasMetaRow =
    startedAtLabel !== undefined || detectedPort !== undefined || exitCode !== undefined;
  const showOutputSection =
    (snapshot !== undefined && Boolean(tail?.ok) && (running || lines.length > 0)) ||
    (!running && Boolean(fallbackOutput) && lines.length > 0);

  return (
    <div data-background-command-details="true" className="mb-1 flex flex-col gap-1.5">
      {command && <CommandPromptBox command={command} />}
      {hasMetaRow && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-12 leading-[1.33] text-[var(--text-tertiary)]">
          {startedAtLabel && <span>{t('chat.agentTask.startedAt', { time: startedAtLabel })}</span>}
          {detectedPort !== undefined && (
            <span
              data-command-local-port={detectedPort}
              className="rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 font-mono text-11 leading-[1.33] text-[var(--text-secondary)]"
            >
              {`localhost:${detectedPort}`}
            </span>
          )}
          {exitCode !== undefined && (
            <span
              data-command-exit-code={exitCode}
              className={cn(
                'font-mono text-11 leading-[1.33] tabular-nums',
                exitCode !== 0 ? 'text-[var(--error-fg)]' : 'text-[var(--text-tertiary)]',
              )}
            >
              {`Exit ${exitCode}`}
            </span>
          )}
        </div>
      )}
      {showOutputSection && (
        <div data-background-command-output="true">
          {running && snapshot && tail?.ok && (
            <p className="mb-0.5 text-12 leading-[1.33] text-[var(--text-tertiary)]">
              {lines.length === 0
                ? t('chat.agentTask.noOutputYet')
                : t('chat.agentTask.recentOutput', {
                    // 读取端算的 ageMs + 本机收到之后经过的时间:两段各自同一时钟,不跨设备相减。
                    time: formatTaskElapsed(
                      tail.ageMs + Math.max(0, now - snapshot.receivedAtMs),
                      t,
                    ),
                  })}
            </p>
          )}
          {lines.length > 0 && (
            <TerminalOutputBox
              text={lines.join('\n')}
              truncated={tail?.ok ? tail.truncated : false}
              maxHeightClass={compact ? 'max-h-[200px]' : 'max-h-60'}
            />
          )}
        </div>
      )}
    </div>
  );
}
