import { ipcMain } from 'electron';
import { isDeviceLinkInvoke } from '../../device-link/invoke-context.js';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer.js';
import { executeConversationSearch, executeQuickSwitcherCatalog } from './search.js';

export function registerSearchIpc(): void {
  ipcMain.handle('local-db:conversations:catalog', async (event, cursor: unknown) => {
    // Remote calls have already passed the authenticated device-link allowlist.
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    return executeQuickSwitcherCatalog(cursor);
  });
  ipcMain.handle('local-db:conversations:search', (_event, payload: unknown) =>
    executeConversationSearch(payload),
  );
}
