import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BACKGROUND_TASK_TAIL_MAX_CHARS,
  BACKGROUND_TASK_TAIL_READ_MAX_BYTES,
  readBackgroundTaskOutputTail,
  readSessionBackgroundTaskOutputTail,
} from '../reader';

let dir: string;

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bg-task-output-'));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('readBackgroundTaskOutputTail', () => {
  it('returns the whole file with size and mtime when under the cap', async () => {
    const file = path.join(dir, 'b1.output');
    await fs.writeFile(file, 'line 1\nline 2\n');
    const result = await readBackgroundTaskOutputTail(file);
    expect(result).toMatchObject({
      ok: true,
      text: 'line 1\nline 2\n',
      size: 14,
      truncated: false,
    });
    if (result.ok) expect(result.ageMs).toBeGreaterThanOrEqual(0);
  });

  it('reads only the tail and drops the partial first line when over the cap', async () => {
    const file = path.join(dir, 'b2.output');
    await fs.writeFile(file, 'aaaaaaaaaa\nbbbb\ncccc\n');
    const result = await readBackgroundTaskOutputTail(file, 12);
    expect(result).toMatchObject({ ok: true, text: 'bbbb\ncccc\n', size: 21, truncated: true });
  });

  it('keeps the tail of a single long line instead of blanking it', async () => {
    const file = path.join(dir, 'b4.output');
    await fs.writeFile(file, `${'x'.repeat(40)}中文进度 99%`);
    const result = await readBackgroundTaskOutputTail(file, 16);
    expect(result).toMatchObject({ ok: true, truncated: true });
    if (result.ok) {
      expect(result.text.endsWith('中文进度 99%')).toBe(true);
      expect(result.text).not.toContain('\uFFFD');
    }
  });

  it('keeps the partial line when the only newline is the trailing one', async () => {
    const file = path.join(dir, 'b5.output');
    await fs.writeFile(file, `${'y'.repeat(40)}\n`);
    const result = await readBackgroundTaskOutputTail(file, 10);
    expect(result).toMatchObject({ ok: true, text: 'yyyyyyyyy\n', truncated: true });
  });

  it('rejects a link whose real target is not an output file', async () => {
    const target = path.join(dir, 'secret.txt');
    // Junctions need no file-symlink privilege on Windows. Canonical extension
    // validation must reject either target before inspecting or opening it.
    if (process.platform === 'win32') await fs.mkdir(target);
    else await fs.writeFile(target, 'secret');
    const link = path.join(dir, 'b6.output');
    await fs.symlink(target, link, process.platform === 'win32' ? 'junction' : 'file');
    expect((await fs.lstat(link)).isSymbolicLink()).toBe(true);
    const stat = vi.spyOn(fs, 'stat');
    const open = vi.spyOn(fs, 'open');
    try {
      expect(await readBackgroundTaskOutputTail(link)).toEqual({ ok: false, reason: 'forbidden' });
      expect(stat).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    } finally { stat.mockRestore(); open.mockRestore(); }
  });

  it('reads through a symlinked parent directory by checking the canonical path', async () => {
    // macOS 的 /tmp → /private/tmp 就是这种形态:上级目录是链接,真实目标仍是 .output 文件。
    const realDir = path.join(dir, 'real');
    await fs.mkdir(realDir);
    await fs.writeFile(path.join(realDir, 'b7.output'), 'via link\n');
    const linkedDir = path.join(dir, 'linked');
    await fs.symlink(realDir, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');
    expect(await readBackgroundTaskOutputTail(path.join(linkedDir, 'b7.output'))).toMatchObject({
      ok: true,
      text: 'via link\n',
    });
  });

  it('returns an empty tail for an empty file', async () => {
    const file = path.join(dir, 'b3.output');
    await fs.writeFile(file, '');
    expect(await readBackgroundTaskOutputTail(file)).toMatchObject({ ok: true, text: '', size: 0 });
  });

  it('rejects non-.output files, relative paths, directories and non-strings', async () => {
    const txt = path.join(dir, 'secret.txt');
    await fs.writeFile(txt, 'x');
    const folder = path.join(dir, 'folder.output');
    await fs.mkdir(folder);
    expect(await readBackgroundTaskOutputTail(txt)).toEqual({ ok: false, reason: 'forbidden' });
    expect(await readBackgroundTaskOutputTail('tasks/b1.output')).toEqual({
      ok: false,
      reason: 'forbidden',
    });
    expect(await readBackgroundTaskOutputTail(123)).toEqual({ ok: false, reason: 'forbidden' });
    expect(await readBackgroundTaskOutputTail(folder)).toEqual({ ok: false, reason: 'forbidden' });
  });

  it('reports a missing file as not_found', async () => {
    expect(await readBackgroundTaskOutputTail(path.join(dir, 'gone.output'))).toEqual({
      ok: false,
      reason: 'not_found',
    });
  });

  it('reads up to 64KB by default, strips ANSI + folds \\r, returns byteSize, and caps text cleanly', async () => {
    expect(BACKGROUND_TASK_TAIL_READ_MAX_BYTES).toBe(65_536);
    expect(BACKGROUND_TASK_TAIL_MAX_CHARS).toBe(8_000);

    const ansiFile = path.join(dir, 'ansi.output');
    await fs.writeFile(
      ansiFile,
      '\u001b[32m✓\u001b[39m build ok\ndownloading 10%\rdownloading 100%\n',
    );
    const ansiRes = await readBackgroundTaskOutputTail(ansiFile);
    expect(ansiRes).toMatchObject({
      ok: true,
      text: '✓ build ok\ndownloading 100%\n',
      truncated: false,
    });
    if (ansiRes.ok) {
      expect(ansiRes.byteSize).toBe(ansiRes.size);
    }

    const largeFile = path.join(dir, 'large64k.output');
    const chunk = Array.from({ length: 2000 }, (_, i) => `row-${String(i).padStart(4, '0')}-${'x'.repeat(32)}`).join('\n') + '\n';
    await fs.writeFile(largeFile, chunk);
    const largeRes = await readBackgroundTaskOutputTail(largeFile);
    expect(largeRes).toMatchObject({
      ok: true,
      truncated: true,
      size: Buffer.byteLength(chunk),
      byteSize: Buffer.byteLength(chunk),
    });
    if (largeRes.ok) {
      expect(largeRes.text.length).toBeLessThanOrEqual(BACKGROUND_TASK_TAIL_MAX_CHARS);
      expect(largeRes.text.startsWith('row-')).toBe(true);
      expect(largeRes.text.endsWith('row-1999-' + 'x'.repeat(32) + '\n')).toBe(true);
    }

    const lineCapped = await readBackgroundTaskOutputTail(largeFile, { maxLines: 3 });
    expect(lineCapped).toMatchObject({ ok: true, truncated: true });
    if (lineCapped.ok) {
      expect(lineCapped.text.trim().split('\n')).toHaveLength(3);
    }
  });
});

describe('readSessionBackgroundTaskOutputTail', () => {
  it('reads only the output file registered for that running task', async () => {
    const own = path.join(dir, 'own.output');
    const other = path.join(dir, 'other.output');
    await fs.writeFile(own, 'mine\n');
    await fs.writeFile(other, 'someone else\n');
    const source = {
      listBackgroundTasks: () => [
        { taskId: 'own', outputFile: own },
        { taskId: 'other-task', outputFile: other },
      ],
    };
    expect(await readSessionBackgroundTaskOutputTail(source, 'own')).toMatchObject({
      ok: true,
      text: 'mine\n',
    });
    // 传路径而不是任务 id 得不到任何文件。
    expect(await readSessionBackgroundTaskOutputTail(source, other)).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });

  it('is unavailable for unknown or finished tasks and sessions without a registry', async () => {
    const source = { listBackgroundTasks: () => [{ taskId: 'no-file' }] };
    expect(await readSessionBackgroundTaskOutputTail(source, 'gone')).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(await readSessionBackgroundTaskOutputTail(source, 'no-file')).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(await readSessionBackgroundTaskOutputTail(undefined, 'own')).toEqual({
      ok: false,
      reason: 'unavailable',
    });
    expect(await readSessionBackgroundTaskOutputTail(source, 42)).toEqual({
      ok: false,
      reason: 'forbidden',
    });
  });

  it('matches by fallback toolUseId and derives Antigravity task-<n>.log within the bound conversation', async () => {
    const convId = '403037ff-c37a-4af3-9b18-64c078cc3eae';
    const otherConvId = '11111111-2222-3333-4444-555555555555';
    const geminiDir = path.join(dir, '.gemini');
    const tasksDir = path.join(
      geminiDir,
      'antigravity-cli',
      'brain',
      convId,
      '.system_generated',
      'tasks',
    );
    await fs.mkdir(tasksDir, { recursive: true });
    const logFile = path.join(tasksDir, 'task-17.log');
    await fs.writeFile(logFile, 'epoch 1/10 loss=0.312\nepoch 2/10 loss=0.204\n');

    const source = {
      listBackgroundTasks: () => [
        {
          taskId: `${convId}/task-17`,
          toolUseId: 'call_bg_17',
        },
        {
          taskId: `${otherConvId}/task-99`,
          toolUseId: 'call_other_99',
        },
      ],
    };

    // Lookup via original toolUseId resolves to `<convId>/task-17` and derives `task-17.log`.
    expect(
      await readSessionBackgroundTaskOutputTail(source, 'call_bg_17', {
        fallbackGeminiDirs: [geminiDir],
        expectedConversationId: convId,
      }),
    ).toMatchObject({
      ok: true,
      text: 'epoch 1/10 loss=0.312\nepoch 2/10 loss=0.204\n',
    });

    // Cross-session conversation ID mismatch is rejected as unavailable.
    expect(
      await readSessionBackgroundTaskOutputTail(source, 'call_other_99', {
        fallbackGeminiDirs: [geminiDir],
        expectedConversationId: convId,
      }),
    ).toEqual({
      ok: false,
      reason: 'unavailable',
    });

    // Verified Brain descendant subagent (`subagents/<childConvId>.json`) can stream its child task log,
    // even when not registered in root `source.listBackgroundTasks()`, while unlinked UUIDs stay rejected.
    const childConvId = '33333333-4444-4555-8666-777777777777';
    const subagentsDir = path.join(
      geminiDir,
      'antigravity-cli',
      'brain',
      convId,
      '.system_generated',
      'subagents',
    );
    const childTasksDir = path.join(
      geminiDir,
      'antigravity-cli',
      'brain',
      childConvId,
      '.system_generated',
      'tasks',
    );
    await fs.mkdir(subagentsDir, { recursive: true });
    await fs.mkdir(childTasksDir, { recursive: true });
    await fs.writeFile(
      path.join(subagentsDir, `${childConvId}.json`),
      JSON.stringify({ conversationId: childConvId, state: 'SUBAGENT_STATE_RUNNING' }),
    );
    await fs.writeFile(
      path.join(childTasksDir, 'task-683.log'),
      'window 1/12 PF=1.41 PnL=+33.97U\n',
    );

    expect(
      await readSessionBackgroundTaskOutputTail(undefined, `${childConvId}/task-683`, {
        fallbackGeminiDirs: [geminiDir],
        expectedConversationId: convId,
      }),
    ).toMatchObject({
      ok: true,
      text: 'window 1/12 PF=1.41 PnL=+33.97U\n',
    });

    expect(
      await readSessionBackgroundTaskOutputTail(undefined, `${otherConvId}/task-99`, {
        fallbackGeminiDirs: [geminiDir],
        expectedConversationId: convId,
      }),
    ).toEqual({
      ok: false,
      reason: 'unavailable',
    });
  });
});
