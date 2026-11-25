export const NEW_BOT_DEFAULT_HARNESS = 'pi' as const;
export const NEW_BOT_DEFAULT_PI_MODEL = 'z-ai/glm-5.3-flash';
export const NEW_BOT_DEFAULT_PI_PROVIDER = 'xd';

export type BotPermissionMode = 'ask' | 'auto' | 'trusted';

/** Default permission mode for newly created buddies when uncustomized. */
export const NEW_BOT_DEFAULT_PERMISSIONS: BotPermissionMode = 'auto';

export function isExplicitBotPermissionMode(value: unknown): value is BotPermissionMode {
  return value === 'ask' || value === 'auto' || value === 'trusted';
}

/** Read an existing profile's permission mode; unknown values stay conservative. */
export function normalizeBotPermissions(value: unknown): BotPermissionMode {
  return value === 'trusted' || value === 'auto' ? value : 'ask';
}

export function botPermissionToSessionMode(
  mode: BotPermissionMode,
): 'ask' | 'auto' | 'bypassPermissions' {
  return mode === 'trusted' ? 'bypassPermissions' : mode;
}

export function sessionModeToBotPermission(mode: string): BotPermissionMode {
  return mode === 'bypassPermissions' ? 'trusted' : mode === 'auto' ? 'auto' : 'ask';
}
