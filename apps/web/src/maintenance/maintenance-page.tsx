import { Button } from '@1minitman/ui-web';
import { useState } from 'react';
import { Frame } from '../auth/frame';
import { t } from '../lib/i18n';
import { statusHost, windowTime, type Maintenance } from '../lib/maintenance';
import { readConfig, windowMessage } from './store';

type Shown = Exclude<Maintenance, { mode: 'none' }>;

/**
 * The whole app paused (a `maintenance` window that is not read-only): one page, no sign-in form.
 * From the mobile board OB1's maintenance state (GAP-MOD02-49): the title, the window's message,
 * when it is expected to end, the status page, and a retry that says it is checking.
 */
export const MaintenancePage = ({ maintenance }: { maintenance: Shown }) => {
  const [checking, setChecking] = useState(false);
  const [tries, setTries] = useState(0);
  const retry = async () => {
    setChecking(true);
    await readConfig();
    setTries((count) => count + 1);
    setChecking(false);
  };
  return (
    <Frame
      title={t('maintenance.title')}
      lead={windowMessage(maintenance)}
      step="maintenance"
      data-testid="maintenance"
    >
      {maintenance.until ? (
        <p className="font-bold" data-testid="maintenance.until">
          {t('maintenance.expectedBack', { time: windowTime(maintenance.until) })}
        </p>
      ) : null}
      <div role="status" className="text-body-sm text-fg-2" data-testid="maintenance.checked">
        {checking
          ? t('maintenance.checking')
          : tries > 0
            ? t('maintenance.stillWorking', { count: tries })
            : null}
      </div>
      <Button
        variant="secondary"
        loading={checking}
        data-testid="maintenance.retry"
        onClick={() => void retry()}
      >
        {t('common.retry')}
      </Button>
      {maintenance.statusUrl ? (
        <a
          href={maintenance.statusUrl}
          className="text-body-sm font-bold underline underline-offset-2"
          data-testid="maintenance.status"
        >
          {t('maintenance.statusUpdates', { host: statusHost(maintenance.statusUrl) })}
        </a>
      ) : null}
    </Frame>
  );
};
