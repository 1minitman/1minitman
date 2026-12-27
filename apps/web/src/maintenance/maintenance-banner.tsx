import { Notice } from '@1minitman/ui-web';
import { t } from '../lib/i18n';
import { statusHost, windowTime } from '../lib/maintenance';
import { useConfig, windowMessage } from './store';

/**
 * Read-only mode and the offline banner (MOD-02-WEB-03): the app stays usable, with the window's
 * message at the top of every page, after W06's banner pattern (a status message, not an alert).
 * In read-only mode the API refuses writes with 503 `maintenance`, and the page says the same.
 */
export const MaintenanceBanner = () => {
  const { maintenance } = useConfig();
  if (maintenance.mode !== 'readOnly' && maintenance.mode !== 'banner') return null;
  return (
    <div data-testid="maintenance.banner">
      {/* P-1080 (TRX-856): a status message, so `live` (a Notice is not live by default). */}
      <Notice tone="warning" live title={windowMessage(maintenance)}>
        {maintenance.until ? (
          <p>{t('maintenance.expectedBack', { time: windowTime(maintenance.until) })}</p>
        ) : null}
        {maintenance.statusUrl ? (
          <a href={maintenance.statusUrl} className="font-bold underline underline-offset-2">
            {t('maintenance.statusUpdates', { host: statusHost(maintenance.statusUrl) })}
          </a>
        ) : null}
      </Notice>
    </div>
  );
};
