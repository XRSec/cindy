import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { PermissionSelector } from '@/components/new-chat/PermissionSelector';
import { additionalSettings } from '@/components/settings/AdditionalSettings.settings-search';
import { DefaultOverrideControls } from '@/components/settings/DefaultOverrideControls';
import { useSettingDefinition } from '@/components/settings/useSettingDefinition';
import {
  SETTINGS_HINT,
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { botPermissionToSessionMode, sessionModeToBotPermission } from './botCapabilityDefaults';
import {
  ensureBotGlobalSettingsLoaded,
  getNewBotDefaultPermissions,
  isNewBotDefaultPermissionsCustomized,
  resetBotGlobalDefaultPermissions,
  setBotGlobalDefaultPermissions,
  subscribeBotDefaultPermissions,
} from './botStore';
import { useBotTranslation } from './botPronounContext';
import { useBotReplyTargetPreference } from './useBotReplyTargetPreference';

const BOT_DEFAULT_PERMISSION_MODES = ['ask', 'auto', 'bypassPermissions'] as const;

export function BotsGlobalSettingsSection() {
  const { t } = useBotTranslation();
  const permissionSetting = useSettingDefinition(additionalSettings.botDefaultPermission, t);
  const replySetting = useSettingDefinition(additionalSettings.botReplyTarget, t);
  const replyTarget = useBotReplyTargetPreference();

  const defaultPermissions = useSyncExternalStore(
    subscribeBotDefaultPermissions,
    getNewBotDefaultPermissions,
  );
  const permissionCustomized = useSyncExternalStore(
    subscribeBotDefaultPermissions,
    isNewBotDefaultPermissionsCustomized,
  );

  const [permissionPending, setPermissionPending] = useState(false);
  const [permissionNotice, setPermissionNotice] = useState<string | null>(null);
  const permissionPendingRef = useRef(false);

  useEffect(() => {
    void ensureBotGlobalSettingsLoaded();
  }, []);

  const runPermissionMutation = (operation: () => Promise<void>, restoring = false) => {
    if (permissionPendingRef.current) return;
    permissionPendingRef.current = true;
    setPermissionPending(true);
    setPermissionNotice(null);
    void operation()
      .catch((error: unknown) => {
        setPermissionNotice(
          restoring
            ? t('bots.globalSettings.restoreFailed')
            : error instanceof Error ? error.message : String(error),
        );
      })
      .finally(() => {
        permissionPendingRef.current = false;
        setPermissionPending(false);
      });
  };

  return (
    <SettingsSection title={t('bots.globalSettings.title')}>
      <SettingsCard>
        <SettingsRow
          {...permissionSetting.anchorProps}
          title={permissionSetting.title}
          hint={permissionSetting.description}
          trailing={
            <div className="flex shrink-0 items-center gap-2">
              <DefaultOverrideControls
                isCustomized={permissionCustomized === true}
                disabled={permissionPending}
                onReset={() => runPermissionMutation(resetBotGlobalDefaultPermissions, true)}
              />
              <div className="w-[168px] shrink-0">
                <PermissionSelector
                  {...permissionSetting.controlProps}
                  permissionMode={botPermissionToSessionMode(defaultPermissions)}
                  vendorKey="cc"
                  triggerVariant="field"
                  allowedModes={BOT_DEFAULT_PERMISSION_MODES}
                  disabled={permissionPending}
                  ariaContext={permissionSetting.title}
                  onPermissionModeChange={(mode) => {
                    const next = sessionModeToBotPermission(mode);
                    runPermissionMutation(() => setBotGlobalDefaultPermissions(next));
                  }}
                />
              </div>
            </div>
          }
        />
        {permissionNotice ? (
          <p className={cn(SETTINGS_HINT, 'px-4 pb-4')} role="status">
            {permissionNotice}
          </p>
        ) : null}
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
