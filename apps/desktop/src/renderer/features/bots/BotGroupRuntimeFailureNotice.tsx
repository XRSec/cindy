import { useTranslation } from 'react-i18next';
import { isBotGroupRuntimeFailureCode, readBotGroupRuntimeFailureReason } from '../../../shared/botGroupChat';

export function BotGroupRuntimeFailureNotice({
  name,
  code,
  reason,
  align = 'center',
}: {
  name: string;
  code: unknown;
  reason?: unknown;
  align?: 'center' | 'left';
}) {
  const { t } = useTranslation();
  if (!isBotGroupRuntimeFailureCode(code)) return null;
  const publicReason = readBotGroupRuntimeFailureReason(code, reason);
  return (
    <p
      className={
        align === 'left'
          ? 'whitespace-pre-line text-left text-14 leading-[1.714286] text-[var(--text-primary)]'
          : 'mx-auto max-w-[560px] whitespace-pre-line text-center text-13 leading-5 text-[var(--text-primary)]'
      }
    >
      {t(publicReason ? `bots.groupChat.notice.runtimeFailureReason.${publicReason}` : `bots.groupChat.notice.runtimeFailure.${code}`, { name })}
    </p>
  );
}
