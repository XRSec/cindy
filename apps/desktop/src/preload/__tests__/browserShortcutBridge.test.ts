/**
 * 测试价值
 * - 生产入口与可观察结果：preload 暴露的 `electronAPI.onRsbBrowserCommand` 仅透传白名单内的 `open-quick-switcher` 命令且剥离原始 IPC event，退订后不再回调。
 * - Bug／规则依据：electron-security-and-process-boundaries.md preload 白名单与 event 隔离契约。
 * - 现有覆盖缺口：webview-security.test.ts 覆盖 main 端派发，未覆盖 preload 侧过滤与退订生命周期。
 * - 最小失败输入：`{ command: 'unknown' }` / `null` 载荷及包含 `sender` 的原始 IPC event。
 * - tier：unit（单次加载 preload，内存 mock contextBridge/ipcRenderer）。
 */
import { contextBridge, ipcRenderer } from 'electron';
import { afterAll, expect, it, vi } from 'vitest';

afterAll(() => vi.restoreAllMocks());

it('passes quick switcher commands through the real preload without exposing events or unknown commands', async () => {
  let bridge: Pick<Window['electronAPI'], 'onRsbBrowserCommand'> | undefined;
  vi.spyOn(ipcRenderer, 'sendSync').mockImplementation((channel) =>
    channel === 'get-app-display-version-info' ? { display: 'test', detail: 'test' } : undefined,
  );
  vi.spyOn(contextBridge, 'exposeInMainWorld').mockImplementation((name, api) => {
    if (name === 'electronAPI') bridge = api;
  });
  await import('../preload');
  expect(bridge).toBeDefined();
  const callback = vi.fn();
  const unsubscribe = bridge!.onRsbBrowserCommand(callback);
  const event = { sender: 'must not reach the renderer' };
  try {
    ipcRenderer.emit('rsb:browser-command', event, { command: 'open-quick-switcher' });
    expect(callback).toHaveBeenCalledExactlyOnceWith({ command: 'open-quick-switcher' });
    for (const payload of [null, {}, { command: 'unknown' }]) {
      ipcRenderer.emit('rsb:browser-command', event, payload);
    }
    expect(callback).toHaveBeenCalledOnce();
  } finally {
    unsubscribe();
  }
  ipcRenderer.emit('rsb:browser-command', event, { command: 'open-quick-switcher' });
  expect(callback).toHaveBeenCalledOnce();
});
