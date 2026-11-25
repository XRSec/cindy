/**
 * New companions default to automatic review (configurable in Settings). Full access
 * is an explicit user choice. Existing profiles retain their stored choice; missing
 * values remain ask.
 */
export {
  NEW_BOT_DEFAULT_PERMISSIONS,
  botPermissionToSessionMode,
  isExplicitBotPermissionMode,
  normalizeBotPermissions,
  sessionModeToBotPermission,
  type BotPermissionMode,
} from '../../../shared/botDefaults';

/**
 * Was this memory record planted at join time by a machine-generated seed
 * (as opposed to something the user wrote)? Only the AI-draft creation path
 * ever produced these — its numbered `start-<n>` slugs are the sole surviving
 * signature now that both memory-seed producers (the template gallery and the
 * AI-draft flow) are gone. Historical rows from either producer keep reading
 * correctly through this pattern; no new bot can add to the set today.
 */
const GENERATED_SEED_SLUG_PATTERN = /^start-[1-9]\d*$/;

export function isBotSeedMemorySlug(slug: string): boolean {
  return GENERATED_SEED_SLUG_PATTERN.test(slug);
}
