import { Button, CodeBlock, Notice, StatusBadge } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { canReplay, webhookTone } from '../lib/billing-ops';
import { t } from '../lib/i18n';
import { problemOf } from '../lib/problem';
import { LedgerTabs } from '../revenue/ledger-tabs';
import { OpsDialog } from '../revenue/ops-dialog';
import { useOpsActions, webhookQuery1 } from '../revenue/ops-queries';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A19 `/revenue/webhooks/:id` (MOD-10-ADM-01, P-0911; TRX-686): one billing event: its
// provider, type, signature, status, attempts and last error; the payload as the API returns it
// (personal fields masked there) and the processing log. "Replay" (billing.webhooks_replay, a
// reason) only for a failed, signed event: the API puts it back to `received` for billing.sync,
// which dedupes on the provider and event id, so replaying twice changes nothing the second time.

export const Route = createFileRoute('/revenue/webhooks/$webhookId')({ component: WebhookPage });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function WebhookPage() {
  const { webhookId } = Route.useParams();
  const valid = UUID.test(webhookId);
  const query = useQuery({ ...webhookQuery1(webhookId), enabled: valid });
  const { holds } = useHolds();
  const [replaying, setReplaying] = useState(false);
  const { run, busy } = useOpsActions();
  const crumbs = breadcrumbsFor('/revenue/webhooks');
  const title = t('admin.billing.webhook');

  if (!valid || (query.isError && problemOf(query.error).reason === 'not_found')) {
    return (
      <>
        <PageHeader title={title} crumbs={crumbs} />
        <div data-testid="billing.not_found">
          <Notice tone="error" title={t('admin.billing.not_found')} />
        </div>
      </>
    );
  }
  if (query.isPending) return <Loading />;
  if (query.isError) {
    return (
      <>
        <PageHeader title={title} crumbs={crumbs} />
        <LoadFailed
          title={t('admin.billing.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      </>
    );
  }
  const { webhook, payload, attempt_log } = query.data;
  const replayable = canReplay(webhook) && holds('billing.webhooks_replay');

  return (
    <>
      <PageHeader
        title={title}
        crumbs={crumbs}
        actions={
          replayable ? (
            <Button onClick={() => setReplaying(true)} data-testid="billing.replay">
              {t('admin.billing.replay')}
            </Button>
          ) : undefined
        }
      />
      <LedgerTabs />
      <section aria-label={title} className="rounded-md border border-border p-4">
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-body-sm">
          <dt className="text-fg-2">{t('admin.billing.column_received')}</dt>
          <dd>{formatDayTime(webhook.received_at)}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_provider')}</dt>
          <dd className="font-mono">{webhook.provider}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_event_type')}</dt>
          <dd className="font-mono">{webhook.event_type}</dd>
          <dt className="text-fg-2">{t('admin.billing.event_id')}</dt>
          <dd className="font-mono">{webhook.event_id}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_signature')}</dt>
          <dd>
            {t(
              webhook.signature_valid
                ? 'admin.billing.signature_valid'
                : 'admin.billing.signature_invalid',
            )}
          </dd>
          <dt className="text-fg-2">{t('admin.billing.column_status')}</dt>
          <dd data-testid="billing.webhook_status">
            <StatusBadge tone={webhookTone(webhook.status)}>{webhook.status}</StatusBadge>
          </dd>
          <dt className="text-fg-2">{t('admin.billing.column_attempts')}</dt>
          <dd className="font-mono">{webhook.attempts}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_last_error')}</dt>
          <dd className="font-mono" data-testid="billing.webhook_error">
            {webhook.last_error
              ? `${webhook.last_error}${webhook.permanent ? ` · ${t('admin.billing.permanent')}` : ''}`
              : '—'}
          </dd>
          <dt className="text-fg-2">{t('admin.billing.column_processed')}</dt>
          <dd>{webhook.processed_at ? formatDayTime(webhook.processed_at) : '—'}</dd>
        </dl>
      </section>
      {!replayable && webhook.status === 'failed' && !webhook.signature_valid ? (
        <p className="mt-3 text-body-sm text-fg-2" data-testid="billing.replay_unsigned">
          {t('admin.billing.replay_unsigned')}
        </p>
      ) : null}
      <section className="mt-6" aria-labelledby="billing-payload">
        <h2 id="billing-payload" className="mb-2 text-heading-sm">
          {t('admin.billing.payload')}
        </h2>
        <CodeBlock
          code={JSON.stringify(payload, null, 2)}
          label={t('admin.billing.payload')}
          copyLabel={t('admin.billing.copy')}
          copiedLabel={t('admin.billing.copied')}
        />
      </section>
      <section className="mt-6" aria-labelledby="billing-log">
        <h2 id="billing-log" className="mb-2 text-heading-sm">
          {t('admin.billing.attempt_log')}
        </h2>
        {attempt_log.length === 0 ? (
          <p className="text-body-sm text-fg-2">{t('admin.billing.attempt_log_empty')}</p>
        ) : (
          <CodeBlock
            code={JSON.stringify(attempt_log, null, 2)}
            label={t('admin.billing.attempt_log')}
            copyLabel={t('admin.billing.copy')}
            copiedLabel={t('admin.billing.copied')}
          />
        )}
      </section>
      {replaying ? (
        <OpsDialog
          kind="replay"
          explain="admin.billing.explain_replay"
          busy={busy}
          onClose={() => setReplaying(false)}
          onConfirm={(reason) => {
            void run({ kind: 'replay', webhookId: webhook.id }, reason).then((outcome) => {
              if (outcome === 'done' || outcome === 'refused') setReplaying(false);
            });
          }}
        />
      ) : null}
    </>
  );
}
