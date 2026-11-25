import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  readBotDefaultPermission,
  readBotDefaultPermissionSettingsState,
  resetBotDefaultPermissionSettings,
  writeBotDefaultPermissionSettings,
} from '../bot-default-permission-settings-store';

vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ dataOwnerId: 'owner-a:1' }),
  activeOwnerScopeKey: () => 'owner-a:1',
  ownerScopedUserDataPath: () => '',
}));

const roots: string[] = [];

async function testRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-bot-default-permission-'));
  roots.push(root);
  return root;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

// Unit regression: verify owner-scoped default/override separation and reset semantics
// directly through the production store API (unit tier; min failing input: missing file or invalid mode).
describe('bot default permission settings store', () => {
  it('defaults to auto without creating an override file', async () => {
    const rootPath = await testRoot();
    expect(await readBotDefaultPermissionSettingsState({ rootPath })).toMatchObject({
      isCustomized: false,
      value: { permissions: 'auto' },
    });
    expect(await readBotDefaultPermission({ rootPath })).toBe('auto');
    await expect(fs.stat(path.join(rootPath, 'bot-default-permission-settings.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  it('persists explicit overrides including auto and removes the override file on reset', async () => {
    const rootPath = await testRoot();
    const writtenTrusted = await writeBotDefaultPermissionSettings('trusted', { rootPath });
    expect(writtenTrusted).toMatchObject({
      isCustomized: true,
      value: { permissions: 'trusted' },
    });
    expect(await readBotDefaultPermission({ rootPath })).toBe('trusted');

    const writtenAuto = await writeBotDefaultPermissionSettings('auto', { rootPath });
    expect(writtenAuto).toMatchObject({
      isCustomized: true,
      value: { permissions: 'auto' },
    });

    await expect(writeBotDefaultPermissionSettings('invalid', { rootPath })).rejects.toThrow(
      'Invalid default permission mode',
    );

    const reset = await resetBotDefaultPermissionSettings({ rootPath });
    expect(reset).toMatchObject({
      isCustomized: false,
      value: { permissions: 'auto' },
    });
    await expect(fs.stat(path.join(rootPath, 'bot-default-permission-settings.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });
});
