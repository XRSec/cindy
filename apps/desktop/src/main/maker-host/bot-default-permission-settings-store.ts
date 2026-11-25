import { app } from 'electron';
import path from 'node:path';
import {
  isExplicitBotPermissionMode,
  NEW_BOT_DEFAULT_PERMISSIONS,
  type BotPermissionMode,
} from '../../shared/botDefaults.js';
import { activeOwnerScopeKey, getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from './logger-adapter.js';
import {
  createOverrideSettingsFile,
  type OverrideSettingsState,
} from './override-settings-file.js';

const log = desktopMakerLogger.child('bot-default-permission-settings-store');

export interface BotDefaultPermissionSettings {
  permissions: BotPermissionMode;
}

const DEFAULTS: BotDefaultPermissionSettings = {
  permissions: NEW_BOT_DEFAULT_PERMISSIONS,
};

function normalize(raw: unknown): BotDefaultPermissionSettings {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  return {
    permissions: isExplicitBotPermissionMode(record.permissions)
      ? record.permissions
      : NEW_BOT_DEFAULT_PERMISSIONS,
  };
}

function settingsFilePath(rootPath?: string): string {
  return path.join(rootPath ?? app.getPath('userData'), 'bot-default-permission-settings.json');
}

const stores = new Map<
  string,
  ReturnType<typeof createOverrideSettingsFile<BotDefaultPermissionSettings>>
>();

function currentStore(rootPath?: string) {
  const ownerRoot = rootPath
    ?? (getActiveAppSession().dataOwnerId ? ownerScopedUserDataPath() : null);
  const key = ownerRoot ?? '<global>';
  let current = stores.get(key);
  if (!current) {
    current = createOverrideSettingsFile<BotDefaultPermissionSettings>({
      filePath: () => settingsFilePath(ownerRoot ?? undefined),
      defaults: DEFAULTS,
      normalize,
      log,
      label: 'bot-default-permission',
      scopeKey: rootPath
        ? () => `root:${rootPath}`
        : activeOwnerScopeKey,
    });
    stores.set(key, current);
  }
  return current;
}

/** Read owner-scoped default permission state for newly created buddies. */
export async function readBotDefaultPermissionSettingsState(
  options?: { rootPath?: string },
): Promise<OverrideSettingsState<BotDefaultPermissionSettings>> {
  const store = currentStore(options?.rootPath);
  store.invalidateIfChanged();
  return store.readState();
}

export async function readBotDefaultPermission(
  options?: { rootPath?: string },
): Promise<BotPermissionMode> {
  return (await readBotDefaultPermissionSettingsState(options)).value.permissions;
}

export async function writeBotDefaultPermissionSettings(
  permissions: unknown,
  options?: { rootPath?: string },
): Promise<OverrideSettingsState<BotDefaultPermissionSettings>> {
  if (!isExplicitBotPermissionMode(permissions)) {
    throw new Error('Invalid default permission mode for buddies');
  }
  const store = currentStore(options?.rootPath);
  await store.writePatchAtomic({ permissions }, { preserveDefaults: true });
  log.info('Bot default permission setting written', { permissions });
  return store.readState();
}

/** Clear only the current owner's override and restore the built-in default (`auto`). */
export async function resetBotDefaultPermissionSettings(
  options?: { rootPath?: string },
): Promise<OverrideSettingsState<BotDefaultPermissionSettings>> {
  const owner = activeOwnerScopeKey();
  await currentStore(options?.rootPath).resetAtomic();
  if (!options?.rootPath && activeOwnerScopeKey() !== owner) {
    throw new Error('Bot default permission owner changed');
  }
  return readBotDefaultPermissionSettingsState(options);
}
