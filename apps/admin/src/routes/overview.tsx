import { KeyValueList, StatusBadge } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { healthQuery, readinessQuery } from '../lib/api';
import { t } from '../lib/i18n';
import { PageHeader } from '../shell/page-header';

export const Route = createFileRoute('/overview')({ component: Overview });

// P-1080 (TRX-856): the status lines ("Running · v0.1.0 · staging") wrap on a 320 px screen
// instead of making the page scroll sideways (WCAG 1.4.10).
const WRAP = 'whitespace-normal';

function Overview() {
  const health = useQuery(healthQuery);
  const ready = useQuery(readinessQuery);
  const checks = ready.data?.checks;

  return (
    <>
      <PageHeader title={t('admin.overview.title')} description={t('admin.overview.description')} />
      <section aria-labelledby="platform" className="max-w-3xl rounded-sm border p-4">
        <h2 id="platform" className="text-h3">
          {t('admin.overview.platform')}
        </h2>
        <KeyValueList
          className="mt-4"
          items={[
            {
              id: 'api',
              label: t('admin.overview.api'),
              value: (
                <span data-testid="overview.status.api">
                  {health.isPending ? (
                    <StatusBadge className={WRAP}>{t('admin.overview.checking')}</StatusBadge>
                  ) : health.isError ? (
                    <StatusBadge tone="error" className={WRAP}>
                      {t('admin.overview.unreachable')}
                    </StatusBadge>
                  ) : (
                    <StatusBadge tone="success" className={WRAP}>
                      {t('admin.overview.running', {
                        version: health.data.version,
                        environment: health.data.environment,
                      })}
                    </StatusBadge>
                  )}
                </span>
              ),
            },
            {
              id: 'database',
              label: t('admin.overview.database'),
              value: (
                <span data-testid="overview.status.database">
                  <Dependency
                    status={checks?.database.status}
                    latency={checks?.database.latency_ms}
                  />
                </span>
              ),
            },
            {
              id: 'redis',
              label: t('admin.overview.redis'),
              value: (
                <span data-testid="overview.status.redis">
                  <Dependency status={checks?.redis.status} latency={checks?.redis.latency_ms} />
                </span>
              ),
            },
          ]}
        />
      </section>
    </>
  );
}

function Dependency({ status, latency }: { status?: 'up' | 'down'; latency?: number }) {
  if (!status) return <StatusBadge className={WRAP}>{t('admin.overview.unknown')}</StatusBadge>;
  return status === 'up' ? (
    <StatusBadge tone="success" className={WRAP}>
      {latency === undefined ? t('admin.overview.up') : t('admin.overview.up_latency', { latency })}
    </StatusBadge>
  ) : (
    <StatusBadge tone="error" className={WRAP}>
      {t('admin.overview.down')}
    </StatusBadge>
  );
}
