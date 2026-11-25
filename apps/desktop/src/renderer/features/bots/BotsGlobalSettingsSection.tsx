import { useEffect, useRef, useState } from 'react';
import { additionalSettings } from '@/components/settings/AdditionalSettings.settings-search';
import { DefaultOverrideControls } from '@/components/settings/DefaultOverrideControls';
import { useSettingDefinition } from '@/components/settings/useSettingDefinition';
import { PermissionSelector } from '@/components/new-chat/PermissionSelector';
import {
  SETTINGS_HINT,
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { useAvailableAgents } from '@/hooks/useAvailableAgents';
import { useProviders } from '@/hooks/useProviders';
import { cn } from '@/lib/utils';
import { BotModelChainEditor } from './BotModelChainEditor';
import { botPermissionToSessionMode, sessionModeToBotPermission } from './botCapabilityDefaults';
import { useBotTranslation } from './botPronounContext';
import {
  ensureBotGlobalSettingsLoaded,
  getEffectiveBotModelChain,
  getNewBotDefaultPermissions,
  isBotGlobalModelChainCustomized,
  isNewBotDefaultPermissionsCustomized,
  resetBotGlobalDefaultPermissions,
  resetBotGlobalModelChain,
  setBotGlobalDefaultPermissions,
  setBotGlobalModelChain,
  subscribeBotDefaultPermissions,
  subscribeBotGlobalModel,
} from './botStore';
import { useBotReplyTargetPreference } from './useBotReplyTargetPreference';

const BOT_DEFAULT_PERMISSION_MODES = ['ask', 'auto', 'bypassPermissions'] as const;

function useSettingsMutationState(restoreFailedMessage: string) {
  const pendingRef = useRef(false);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  const run = (operation: () => Promise<void>, restoring = false) => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setNotice(null);
    void operation()
      .catch((error: unknown) => {
        setNotice(
          restoring
            ? restoreFailedMessage
            : error instanceof Error ? error.message : String(error),
        );
      })
      .finally(() => {
        pendingRef.current = false;
        setPending(false);
      });
  };

  return { pending, notice, run };
}

export function BotsGlobalSettingsSection() {
  const { t } = useBotTranslation();
  const modelSetting = useSettingDefinition(additionalSettings.botModel, t);
  const permissionSetting = useSettingDefinition(additionalSettings.botDefaultPermission, t);
  const replySetting = useSettingDefinition(additionalSettings.botReplyTarget, t);

  // Re-render derived defaults when the shared picker inputs change, including
  // when the empty-chain editor has no ModelSelector mounted yet.
  useProviders();
  useAvailableAgents();

  const [, bumpModelSettings] = useState(0);
  const [, bumpPermissionSettings] = useState(0);
  useEffect(() => {
    const unsubscribeModel = subscribeBotGlobalModel(() => bumpModelSettings((value) => value + 1));
    const unsubscribePermission = subscribeBotDefaultPermissions(() => bumpPermissionSettings((value) => value + 1));
    void ensureBotGlobalSettingsLoaded();
    return () => {
      unsubscribeModel();
      unsubscribePermission();
    };
  }, []);

  const modelChain = getEffectiveBotModelChain();
  const modelCustomized = isBotGlobalModelChainCustomized();
  const defaultPermissions = getNewBotDefaultPermissions();
  const permissionCustomized = isNewBotDefaultPermissionsCustomized();
  const replyTarget = useBotReplyTargetPreference();

  const restoreFailedMessage = t('bots.globalSettings.restoreFailed');
  const modelMutation = useSettingsMutationState(restoreFailedMessage);
  const permissionMutation = useSettingsMutationState(restoreFailedMessage);

  return (
    <SettingsSection title={t('bots.globalSettings.title')}>
      <SettingsCard>
        <fieldset
          {...modelSetting.anchorProps}
          disabled={modelMutation.pending}
          aria-busy={modelMutation.pending}
          className="min-w-0"
        >
          <BotModelChainEditor
            {...modelSetting.controlProps}
            layout="settings"
            settingsRows={{
              primaryLabel: modelSetting.title,
              primaryHint: modelSetting.description,
            }}
            disabled={modelMutation.pending}
            value={modelChain}
            onChange={(next) => modelMutation.run(() => setBotGlobalModelChain(next))}
            onRestoreDefault={modelCustomized !== false
              ? () => modelMutation.run(resetBotGlobalModelChain, true)
              : undefined}
          />
        </fieldset>
        {modelMutation.notice ? (
          <p className={cn(SETTINGS_HINT, 'px-4 pb-4')} role="status">
            {modelMutation.notice}
          </p>
        ) : null}
      </SettingsCard>

      <SettingsCard>
        <SettingsRow
          {...permissionSetting.anchorProps}
          title={permissionSetting.title}
          hint={permissionSetting.description}
          trailing={
            <div className="flex shrink-0 items-center gap-2">
              <DefaultOverrideControls
                isCustomized={permissionCustomized === true}
                disabled={permissionMutation.pending}
                onReset={() => permissionMutation.run(resetBotGlobalDefaultPermissions, true)}
              />
              <div className="w-[168px] shrink-0">
                <PermissionSelector
                  {...permissionSetting.controlProps}
                  permissionMode={botPermissionToSessionMode(defaultPermissions)}
                  vendorKey="cc"
                  triggerVariant="field"
                  allowedModes={BOT_DEFAULT_PERMISSION_MODES}
                  disabled={permissionMutation.pending}
                  ariaContext={permissionSetting.title}
                  onPermissionModeChange={(mode) => {
                    const next = sessionModeToBotPermission(mode);
                    permissionMutation.run(() => setBotGlobalDefaultPermissions(next));
                  }}
                />
              </div>
            </div>
          }
        />
        {permissionMutation.notice ? (
          <p className={cn(SETTINGS_HINT, 'px-4 pb-4')} role="status">
            {permissionMutation.notice}
          </p>
        ) : null}
      </SettingsCard>

      <SettingsCard>
        <SettingsRow
          {...replySetting.anchorProps}
          title={replySetting.title}
          hint={replySetting.description}
          trailing={
            <Switch
              {...replySetting.controlProps}
              aria-label={replySetting.title}
              className="shrink-0"
              checked={replyTarget.enabled}
              onCheckedChange={(value) => replyTarget.setEnabled(value === true)}
            />
          }
        />
      </SettingsCard>
    </SettingsSection>
  );
}
