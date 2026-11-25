// @vitest-environment jsdom

/**
 * 设置 › 伙伴（全局默认设置：默认模型与备用链、新伙伴默认权限、回复引用开关）。
 *
 * 沿用历史契约（2026-08-19）：本页只保留真正有运行时消费方的设置，不允许死开关、
 * 假通知文案或已移除的导入/导出 UI 回归；并验证全局默认模型链与新伙伴默认权限的
 * 读写、恢复默认、错误提示和禁用态竞争保护。
 */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mocks = vi.hoisted(() => ({
  ensureBotGlobalSettingsLoaded: vi.fn(async (): Promise<void> => undefined),
  resetBotGlobalModelChain: vi.fn(async (): Promise<void> => undefined),
  modelCustomized: true as boolean | null,
  setBotGlobalModelChain: vi.fn(async (_chain: unknown[]) => undefined),
  defaultPermissions: 'auto' as 'ask' | 'auto' | 'trusted',
  permissionCustomized: false as boolean | null,
  setBotGlobalDefaultPermissions: vi.fn(async (_mode: 'ask' | 'auto' | 'trusted') => undefined),
  resetBotGlobalDefaultPermissions: vi.fn(async (): Promise<void> => undefined),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
  }),
}));
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: () => <div data-testid="model-selector" />,
}));
vi.mock('@/components/new-chat/PermissionSelector', () => ({
  PermissionSelector: ({
    'data-setting-id': settingId,
    permissionMode,
    allowedModes,
    disabled,
    onPermissionModeChange,
  }: {
    'data-setting-id'?: string;
    permissionMode: string;
    allowedModes?: readonly string[];
    disabled?: boolean;
    onPermissionModeChange: (mode: string) => void;
  }) => (
    <div
      data-testid="bot-default-permission-selector"
      data-setting-id={settingId}
      data-mode={permissionMode}
      data-allowed={allowedModes?.join(',') ?? ''}
    >
      <button type="button" disabled={disabled} onClick={() => onPermissionModeChange('ask')}>
        pick-ask
      </button>
      <button type="button" disabled={disabled} onClick={() => onPermissionModeChange('auto')}>
        pick-auto
      </button>
      <button type="button" disabled={disabled} onClick={() => onPermissionModeChange('bypassPermissions')}>
        pick-trusted
      </button>
    </div>
  ),
}));
vi.mock('@/hooks/useProviders', () => ({ useProviders: () => ({}) }));
vi.mock('@/hooks/useAvailableAgents', () => ({ useAvailableAgents: () => ({}) }));
vi.mock('../BotModelChainEditor', () => ({
  BotModelChainEditor: ({
    'data-setting-id': settingId,
    onChange,
    onRestoreDefault,
    disabled,
  }: {
    'data-setting-id'?: string;
    onChange: (value: unknown[]) => void;
    onRestoreDefault?: () => void;
    disabled?: boolean;
  }) => (
    <div data-setting-id={settingId}>
      <button
        type="button"
        disabled={disabled}
        onClick={() =>
          onChange([
            {
              harness: 'pi',
              model: 'z-ai/glm-5.3-flash',
              providerId: 'xd',
              effort: 'high',
              fastMode: false,
            },
          ])
        }
      >
        model-chain-editor
      </button>
      {onRestoreDefault ? (
        <button type="button" disabled={disabled} onClick={onRestoreDefault}>
          restore-default
        </button>
      ) : null}
    </div>
  ),
}));
vi.mock('../botStore', () => ({
  ensureBotGlobalSettingsLoaded: () => mocks.ensureBotGlobalSettingsLoaded(),
  isBotGlobalModelChainCustomized: () => mocks.modelCustomized,
  resetBotGlobalModelChain: () => mocks.resetBotGlobalModelChain(),
  getEffectiveBotModelChain: () => [
    {
      harness: 'pi',
      model: 'z-ai/glm-5.3-flash',
      providerId: 'xd',
      effort: 'high',
      fastMode: false,
    },
  ],
  setBotGlobalModelChain: (chain: unknown[]) => mocks.setBotGlobalModelChain(chain),
  subscribeBotGlobalModel: () => () => {},
  getNewBotDefaultPermissions: () => mocks.defaultPermissions,
  isNewBotDefaultPermissionsCustomized: () => mocks.permissionCustomized,
  setBotGlobalDefaultPermissions: (mode: 'ask' | 'auto' | 'trusted') =>
    mocks.setBotGlobalDefaultPermissions(mode),
  resetBotGlobalDefaultPermissions: () => mocks.resetBotGlobalDefaultPermissions(),
  subscribeBotDefaultPermissions: () => () => {},
}));

import { BotsGlobalSettingsSection } from '../BotsGlobalSettingsSection';

beforeEach(() => {
  mocks.ensureBotGlobalSettingsLoaded.mockClear();
  mocks.setBotGlobalModelChain.mockReset().mockResolvedValue(undefined);
  mocks.resetBotGlobalModelChain.mockReset().mockResolvedValue(undefined);
  mocks.modelCustomized = true;
  mocks.defaultPermissions = 'auto';
  mocks.permissionCustomized = false;
  mocks.setBotGlobalDefaultPermissions.mockReset().mockResolvedValue(undefined);
  mocks.resetBotGlobalDefaultPermissions.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  localStorage.clear();
  cleanup();
});

describe('设置 › 伙伴', () => {
  it('不再摆没人消费的通知开关', () => {
    const { container } = render(<BotsGlobalSettingsSection />);

    // 唯一的开关是「显示回复对应的消息」:私聊气泡读它(BotChatReplyTarget),切换真的落到偏好里。
    const switches = screen.queryAllByRole('switch');
    expect(switches.map((item) => item.getAttribute('aria-label'))).toEqual([
      'bots.globalSettings.showReplyTarget',
    ]);
    fireEvent.click(switches[0]!);
    expect(localStorage.getItem('bots.chat.showReplyTarget')).toBe('true');
    fireEvent.click(switches[0]!);
    expect(localStorage.getItem('bots.chat.showReplyTarget')).toBeNull();
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    expect(container.textContent).not.toContain('quietHours');
    expect(container.textContent).not.toContain('notifications.banner');
    expect(container.textContent).not.toContain('notifications.sound');
  });

  it('连假的通知状态文案和导入导出也不保留', () => {
    const { container } = render(<BotsGlobalSettingsSection />);

    expect(container.textContent).not.toContain('bots.globalSettings.notifications.title');
    expect(container.textContent).not.toContain('bots.globalSettings.notifications.note');
    expect(container.textContent).not.toContain('bots.globalSettings.portability');
    expect(container.textContent).not.toContain('bots.portability');
  });

  it('hydrates settings on mount and wires global model chain edits and reset', async () => {
    const wait = deferred();
    mocks.resetBotGlobalModelChain.mockReturnValueOnce(wait.promise);
    render(<BotsGlobalSettingsSection />);

    expect(mocks.ensureBotGlobalSettingsLoaded).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText('model-chain-editor'));
    await waitFor(() => expect(mocks.setBotGlobalModelChain).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByText('restore-default'));
    expect(screen.getByText('restore-default').closest('fieldset')?.disabled).toBe(true);
    expect(mocks.resetBotGlobalModelChain).toHaveBeenCalledOnce();
    wait.resolve();
    await waitFor(() =>
      expect(screen.getByText('restore-default').closest('fieldset')?.disabled).toBe(false),
    );
  });

  it('keeps model failures visible and hides restore only when known uncustomized', async () => {
    mocks.modelCustomized = false;
    render(<BotsGlobalSettingsSection />);
    expect(screen.queryByText('restore-default')).toBeNull();
    cleanup();

    mocks.modelCustomized = null;
    mocks.resetBotGlobalModelChain.mockRejectedValueOnce(new Error('internal path'));
    render(<BotsGlobalSettingsSection />);
    fireEvent.click(screen.getByText('restore-default'));
    await waitFor(() =>
      expect(screen.getByRole('status').textContent).toBe('bots.globalSettings.restoreFailed'),
    );
    fireEvent.click(screen.getByText('restore-default'));
    await waitFor(() => expect(mocks.resetBotGlobalModelChain).toHaveBeenCalledTimes(2));
  });

  it('wires new buddy default permission selection and restore across all three modes', async () => {
    mocks.defaultPermissions = 'trusted';
    mocks.permissionCustomized = true;
    render(<BotsGlobalSettingsSection />);

    const selector = screen.getByTestId('bot-default-permission-selector');
    expect(selector.getAttribute('data-setting-id')).toBe('general.botDefaultPermission');
    expect(selector.getAttribute('data-mode')).toBe('bypassPermissions');
    expect(selector.getAttribute('data-allowed')).toBe('ask,auto,bypassPermissions');

    fireEvent.click(screen.getByText('pick-ask'));
    await waitFor(() =>
      expect(mocks.setBotGlobalDefaultPermissions).toHaveBeenCalledWith('ask'),
    );

    fireEvent.click(screen.getByText('pick-trusted'));
    await waitFor(() =>
      expect(mocks.setBotGlobalDefaultPermissions).toHaveBeenCalledWith('trusted'),
    );

    const restoreBtn = screen.getByRole('button', { name: 'settings.defaults.restore' });
    fireEvent.click(restoreBtn);
    await waitFor(() => expect(mocks.resetBotGlobalDefaultPermissions).toHaveBeenCalledOnce());
  });
});
