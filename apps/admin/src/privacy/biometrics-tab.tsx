import { useQuery } from '@tanstack/react-query';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { t, type MessageKey } from '../lib/i18n';
import { biometricsQuery } from './privacy-read-queries';

// A36 Biometrics (P-1450, TRX-1225; [ADM A36]; rule 25): counts only, never a template, a vendor
// reference or a video. Templates active, deleted and kept for a ban; biometric withdrawals in 30
// days and how many have no template left at the vendor; liveness sessions awaiting video
// deletion; the NDPC registration once filed (`privacy.ndpc_registration`, the owner's, GAP-MOD16-10).

const Count = ({ label, value, testId }: { label: MessageKey; value: number; testId: string }) => (
  <div className="flex flex-col gap-1 rounded-md border border-line p-3">
    <dt className="text-body-sm text-fg-2">{t(label)}</dt>
    <dd className="text-heading-sm font-bold tabular-nums" data-testid={testId}>
      {value}
    </dd>
  </div>
);

export function BiometricsTab() {
  const query = useQuery(biometricsQuery());
  const data = query.data;
  return (
    <section className="flex flex-col gap-6" aria-labelledby="biometrics-heading">
      <h2 id="biometrics-heading" className="text-heading-sm font-bold">
        {t('admin.privacy.tab_biometrics')}
      </h2>
      {query.isPending ? (
        <Loading />
      ) : query.isError || !data ? (
        <LoadFailed
          title={t('admin.privacy.biometrics_load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      ) : (
        <>
          <div data-testid="biometrics.ndpc">
            {data.ndpc_registration?.reference ? (
              <p className="text-body-sm">
                {t('admin.privacy.ndpc_reference', {
                  reference: data.ndpc_registration.reference,
                  filed: data.ndpc_registration.filed_at ?? '—',
                  tier: data.ndpc_registration.tier ?? '—',
                })}
              </p>
            ) : (
              <p className="text-body-sm text-fg-2">{t('admin.privacy.ndpc_not_filed')}</p>
            )}
          </div>
          <dl className="grid grid-cols-1 gap-3 sm:grid-cols-3" data-testid="biometrics.counts">
            <Count
              label="admin.privacy.biometrics_active"
              value={data.templates.active}
              testId="biometrics.active"
            />
            <Count
              label="admin.privacy.biometrics_deleted"
              value={data.templates.deleted}
              testId="biometrics.deleted"
            />
            <Count
              label="admin.privacy.biometrics_retained"
              value={data.templates.retained_for_ban}
              testId="biometrics.retained"
            />
            <Count
              label="admin.privacy.biometrics_withdrawals"
              value={data.withdrawals_30d.total}
              testId="biometrics.withdrawals"
            />
            <Count
              label="admin.privacy.biometrics_withdrawals_done"
              value={data.withdrawals_30d.completed}
              testId="biometrics.withdrawals_done"
            />
            <Count
              label="admin.privacy.biometrics_awaiting_video"
              value={data.sessions_awaiting_video_deletion}
              testId="biometrics.awaiting_video"
            />
          </dl>
        </>
      )}
    </section>
  );
}
