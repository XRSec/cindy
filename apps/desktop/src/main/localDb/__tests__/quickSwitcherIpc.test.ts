/**
 * 测试价值
 * - 生产入口与可观察结果：registerSearchIpc 注册的 `local-db:conversations:catalog` handler 验证可信本机 sender / 已认证 device-link 调用、游标边界与内部错误脱敏。
 * - Bug／规则依据：engineering-conventions.md §2 IPC 错误协议与 electron-security-and-process-boundaries.md sender 信任边界。
 * - 现有覆盖缺口：conversationSearchIpc.test.ts 仅覆盖 `local-db:conversations:search`。
 * - 最小失败输入：不可信 sender、超长/空串 cursor、底层 DB 抛含磁盘路径的 Error。
 * - tier：db（随 localDb/__tests__ 运行，纯内存依赖注入）。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ handle: vi.fn(), list: vi.fn(), trust: vi.fn(), remote: vi.fn() }));
vi.mock('electron', () => ({ ipcMain: { handle: h.handle } }));
vi.mock('../conversationSearch.js', () => ({ searchConversations: vi.fn() }));
vi.mock('../quickSwitcher.js', () => ({ listQuickSwitcherCatalog: h.list }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: h.trust }));
vi.mock('../../device-link/invoke-context.js', () => ({ isDeviceLinkInvoke: h.remote }));

import { registerSearchIpc } from '../ipc/search.desktop.js';
import { createIpcError } from '../../../shared/ipc-errors';

function handler(): (event: unknown, cursor?: unknown) => Promise<unknown> {
  registerSearchIpc();
  return h.handle.mock.calls.find(([channel]) => channel === 'local-db:conversations:catalog')![1];
}
beforeEach(() => {
  vi.resetAllMocks();
  h.remote.mockReturnValue(false);
  h.list.mockResolvedValue({ version: 1, sessions: [], nextCursor: null });
});
describe('title catalogue IPC boundary', () => {
  it('validates the app renderer and passes the opaque page cursor', async () => {
    const event = {};
    await handler()(event, 'last-id');
    expect(h.trust).toHaveBeenCalledWith(event);
    expect(h.list).toHaveBeenCalledWith('last-id');
  });
  it('accepts authenticated device-link dispatch without requiring a BrowserWindow', async () => {
    h.remote.mockReturnValue(true);
    await handler()(null);
    expect(h.trust).not.toHaveBeenCalled();
    expect(h.list).toHaveBeenCalledWith(null);
  });
  it('denies an untrusted local sender before reading any data', async () => {
    h.trust.mockImplementation(() => {
      throw createIpcError('PERMISSION_DENIED', 'untrusted');
    });
    await expect(handler()({})).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(h.list).not.toHaveBeenCalled();
  });
  it.each([1, {}, '', 'x'.repeat(257)])('rejects an invalid cursor', async (cursor) => {
    await expect(handler()({}, cursor)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(h.list).not.toHaveBeenCalled();
  });
  it('does not expose database paths or error details', async () => {
    h.list.mockRejectedValue(new Error('database /private/data/file.db failed'));
    await expect(handler()({})).rejects.toMatchObject({
      code: 'INTERNAL',
      message: expect.not.stringContaining('/private/'),
    });
  });
});
