/**
 * 后台命令输出尾部读取器(任务卡展开区的「最近输出」数据源)。
 *
 * 路径由主进程从会话的后台任务登记(SDK task_started 的 output_file)取得,调用方
 * 不能指定。这里再做一层纵深校验(与 fileReadBytes 同一模型):
 *   - 规范化:先 realpath 解析掉所有符号链接(含上级目录),对真实路径检查绝对路径 +
 *     `.output` 扩展名 + 系统目录黑名单;
 *   - 不跟随打开:打开真实路径时带 O_NOFOLLOW(平台支持时),检查与打开之间末级被换成
 *     链接会直接失败;
 *   - 身份核对:打开后的描述符与检查时的真实路径必须是同一文件(bigint dev/ino,
 *     ino 为 0 视为无法核对、拒绝),且是普通文件。
 * 只读末尾一段,不读全文。
 */
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';

import {
  BACKGROUND_TASK_OUTPUT_EXTENSION,
  type BackgroundTaskOutputTailResult,
} from '../../shared/backgroundTaskOutput.js';
import { buildSystemPathBlocklist, isPathAllowedAgainst } from '../filePathPolicy.js';

/** 单次最多从文件末尾读取 64KB(对齐 Claude Desktop `PN` 尾部读取器)。 */
export const BACKGROUND_TASK_TAIL_READ_MAX_BYTES = 65_536;
/** 返回给渲染进程的最大字符上限(超出时干净裁掉首行残片并标 truncated)。 */
export const BACKGROUND_TASK_TAIL_MAX_CHARS = 8_000;

export interface ReadBackgroundTaskOutputTailOptions {
  maxBytes?: number;
  maxChars?: number;
  maxLines?: number;
}

export type BackgroundTaskOutputTailReadResult =
  | (Extract<BackgroundTaskOutputTailResult, { ok: true }> & {
      byteSize?: number;
    })
  | Extract<BackgroundTaskOutputTailResult, { ok: false }>;

const SYSTEM_PATH_BLOCKLIST = buildSystemPathBlocklist();
const OPEN_NO_FOLLOW = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
const ANTIGRAVITY_TASK_LOG_PATH_RE =
  /[\\/]\.gemini[\\/]antigravity-cli[\\/]brain[\\/][a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}[\\/]\.system_generated[\\/]tasks[\\/]task-\d+\.log$/i;
const ANTIGRAVITY_NATIVE_TASK_ID_RE =
  /^([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\/task-(\d+)$/i;

// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007]*(?:\u0007|\u001b\\)/g;

/** 剥离 ANSI 控制序列并折叠 `\r` 进度覆盖写,保留 `\n` 行结构。 */
export function cleanTerminalTailText(raw: string): string {
  if (!raw) return '';
  const withoutAnsi = raw.replace(ANSI_ESCAPE_RE, '');
  if (!withoutAnsi.includes('\r')) return withoutAnsi;
  return withoutAnsi
    .split('\n')
    .map((line) => {
      if (!line.includes('\r')) return line;
      const segments = line.split('\r').filter((segment) => segment.length > 0);
      return segments.length > 0 ? segments[segments.length - 1] : '';
    })
    .join('\n');
}

function isAllowedOutputPath(filePath: string): boolean {
  const hasAllowedExt =
    path.extname(filePath) === BACKGROUND_TASK_OUTPUT_EXTENSION ||
    ANTIGRAVITY_TASK_LOG_PATH_RE.test(filePath);
  return (
    path.isAbsolute(filePath) &&
    hasAllowedExt &&
    isPathAllowedAgainst(filePath, SYSTEM_PATH_BLOCKLIST)
  );
}

function missingOr(error: unknown, fallback: 'forbidden' | 'read_failed') {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR' ? ('not_found' as const) : fallback;
}

export async function readBackgroundTaskOutputTail(
  filePath: unknown,
  maxBytesOrOptions:
    | number
    | ReadBackgroundTaskOutputTailOptions = BACKGROUND_TASK_TAIL_READ_MAX_BYTES,
): Promise<BackgroundTaskOutputTailReadResult> {
  if (typeof filePath !== 'string' || !isAllowedOutputPath(filePath)) {
    return { ok: false, reason: 'forbidden' };
  }
  const options: ReadBackgroundTaskOutputTailOptions =
    typeof maxBytesOrOptions === 'number'
      ? { maxBytes: maxBytesOrOptions }
      : maxBytesOrOptions;
  const maxBytes = options.maxBytes ?? BACKGROUND_TASK_TAIL_READ_MAX_BYTES;
  const maxChars = options.maxChars ?? BACKGROUND_TASK_TAIL_MAX_CHARS;
  const maxLines = options.maxLines;

  let realPath: string;
  let handle: fs.FileHandle;
  let expected: { dev: bigint; ino: bigint };
  try {
    realPath = await fs.realpath(filePath);
    // 链接目标同样要是允许范围内的 .output 文件,不能借名字合规的链接读别的文件。
    if (!isAllowedOutputPath(realPath)) return { ok: false, reason: 'forbidden' };
    expected = await fs.stat(realPath, { bigint: true });
  } catch (error) {
    return { ok: false, reason: missingOr(error, 'read_failed') };
  }
  try {
    handle = await fs.open(realPath, OPEN_NO_FOLLOW);
  } catch (error) {
    // ELOOP 等:检查之后末级被换成了链接。
    return { ok: false, reason: missingOr(error, 'forbidden') };
  }
  try {
    const stat = await handle.stat({ bigint: true });
    if (
      !stat.isFile() ||
      expected.ino === 0n ||
      stat.dev !== expected.dev ||
      stat.ino !== expected.ino
    ) {
      return { ok: false, reason: 'forbidden' };
    }
    const size = Number(stat.size);
    const start = Math.max(0, size - maxBytes);
    const length = size - start;
    const buffer = Buffer.alloc(length);
    const { bytesRead } =
      length > 0 ? await handle.read(buffer, 0, length, start) : { bytesRead: 0 };
    let text = buffer.subarray(0, bytesRead).toString('utf8');
    let truncated = start > 0;
    if (truncated) {
      // 截断起点可能落在行中间(甚至多字节字符中间),丢掉首行残片。整段只有一条长行
      // (长进度行 / 单行 JSON)时残片就是全部可用输出,保留它,只去掉被切坏的字符。
      const firstNewline = text.indexOf('\n');
      const rest = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
      text = rest.trim() ? rest : text.replace(/^\uFFFD+/, '');
    }
    text = cleanTerminalTailText(text);
    if (typeof maxLines === 'number' && maxLines > 0 && text.length > 0) {
      const hasTrailingNewline = text.endsWith('\n');
      const body = hasTrailingNewline ? text.slice(0, -1) : text;
      const lines = body.split('\n');
      if (lines.length > maxLines) {
        truncated = true;
        text = `${lines.slice(-maxLines).join('\n')}${hasTrailingNewline ? '\n' : ''}`;
      }
    }
    if (text.length > maxChars) {
      truncated = true;
      const sliced = text.slice(-maxChars);
      const firstNewline = sliced.indexOf('\n');
      const rest = firstNewline >= 0 ? sliced.slice(firstNewline + 1) : '';
      text = rest.trim() ? rest : sliced;
    }
    const ageMs = Math.max(0, Date.now() - Number(stat.mtimeMs));
    return { ok: true, text, size, byteSize: size, ageMs, truncated };
  } catch {
    return { ok: false, reason: 'read_failed' };
  } finally {
    await handle.close().catch(() => {});
  }
}

/** 会话侧的后台任务登记(活跃本地会话才有);SSH 远程工作区会话不提供。 */
export interface BackgroundTaskOutputSource {
  listBackgroundTasks(): ReadonlyArray<{
    taskId: string;
    toolUseId?: string;
    outputFile?: string;
  }>;
}

export interface SessionBackgroundTaskOutputFallbackOptions {
  /** Candidate `.gemini` profile directories for Antigravity native task log derivation. */
  fallbackGeminiDirs?: readonly string[];
  /** Root Antigravity conversation UUID owning the session; prevents cross-session derivation. */
  expectedConversationId?: string;
}

function deriveAntigravityTaskLogCandidates(
  nativeTaskId: string,
  options?: SessionBackgroundTaskOutputFallbackOptions,
): string[] {
  const dirs = options?.fallbackGeminiDirs;
  if (!dirs || dirs.length === 0) return [];
  const match = ANTIGRAVITY_NATIVE_TASK_ID_RE.exec(nativeTaskId.trim());
  if (!match?.[1] || !match[2]) return [];
  const convId = match[1];
  if (
    options?.expectedConversationId &&
    convId.toLowerCase() !== options.expectedConversationId.toLowerCase()
  ) {
    return [];
  }
  const stepIdx = match[2];
  return dirs
    .filter((dir) => typeof dir === 'string' && path.isAbsolute(dir))
    .map((dir) =>
      path.join(
        dir,
        'antigravity-cli',
        'brain',
        convId,
        '.system_generated',
        'tasks',
        `task-${stepIdx}.log`,
      ),
    );
}

/**
 * 按 (会话, 任务) 读取运行中后台命令的输出尾部。路径只取自会话的任务登记(或在未携带
 * `file://` 回执时按会话绑定的 Antigravity `<convId>/task-<n>` 推导),调用方无法指定任意路径;
 * 会话不可用、任务已终态或没有可用输出文件 → unavailable。
 */
export async function readSessionBackgroundTaskOutputTail(
  source: BackgroundTaskOutputSource | undefined,
  taskId: unknown,
  fallbackOptions?: SessionBackgroundTaskOutputFallbackOptions,
): Promise<BackgroundTaskOutputTailReadResult> {
  if (typeof taskId !== 'string' || !taskId) return { ok: false, reason: 'forbidden' };
  const matchedTask = source
    ?.listBackgroundTasks()
    .find(
      (task) =>
        task.taskId === taskId ||
        (typeof task.toolUseId === 'string' && task.toolUseId.length > 0 && task.toolUseId === taskId),
    );
  if (!matchedTask) return { ok: false, reason: 'unavailable' };
  if (matchedTask.outputFile) {
    return readBackgroundTaskOutputTail(matchedTask.outputFile);
  }
  const candidates = deriveAntigravityTaskLogCandidates(matchedTask.taskId, fallbackOptions);
  if (candidates.length === 0) return { ok: false, reason: 'unavailable' };
  let lastResult: BackgroundTaskOutputTailReadResult = { ok: false, reason: 'unavailable' };
  for (const candidate of candidates) {
    const res = await readBackgroundTaskOutputTail(candidate);
    if (res.ok) return res;
    lastResult = res;
  }
  return lastResult;
}
