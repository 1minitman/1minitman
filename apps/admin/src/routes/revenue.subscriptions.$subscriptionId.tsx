import { Notice } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, createFileRoute } from '@tanstack/react-router';
import { LoadFailed, Loading } from '../access/rbac-ui';
import { formatDayTime } from '../auth/format';
import { isStoreBilled } from '../lib/billing';
import { t, type MessageKey } from '../lib/i18n';
import { problemOf } from '../lib/problem';
import { subscriptionQuery1 } from '../revenue/billing-queries';
import {
  Credit,
  EnvironmentBadge,
  MemberCell,
  Money,
  providerLabel,
  StatusCell,
  ReviewFlagBadge,
  TrialFlagBadge,
} from '../revenue/ledger-cells';
import { LedgerTabs } from '../revenue/ledger-tabs';
import { SubscriptionActions } from '../revenue/subscription-actions';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';

// Admin spec A19 `/revenue/subscriptions/:id` (MOD-10-ADM-01, P-0888; TRX-663): the plan, its
// provider and environment, its period, grace and scheduled change; the lifecycle timeline, the
// grants, the trial, the member's lapse choice, and the subscription's payments. "billedVia
// decides every action": a store-billed plan says the member changes or cancels it in the store,
// and offers no control that calls our server. The web plan's actions (P-0912) sit under the
// details; a paused plan says who paused it. Opening it writes the API's
// `billing.subscription.view`.

export const Route = createFileRoute('/revenue/subscriptions/$subscriptionId')({
  component: SubscriptionPage,
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function SubscriptionPage() {
  const { subscriptionId } = Route.useParams();
  const valid = UUID.test(subscriptionId);
  const query = useQuery({ ...subscriptionQuery1(subscriptionId), enabled: valid });
  const crumbs = breadcrumbsFor('/revenue/subscriptions');
  const title = t('admin.billing.subscription');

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
  const { subscription: sub, events, grants, transactions, trial, lapse_choice } = query.data;
  const plan = (value: string | null) =>
    value ? t(`admin.billing.plan_${value}` as MessageKey) : '—';

  return (
    <>
      <PageHeader title={title} crumbs={crumbs} />
      <LedgerTabs />
      <section aria-label={title} className="rounded-md border border-border p-4">
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-body-sm">
          <dt className="text-fg-2">{t('admin.billing.column_member')}</dt>
          <dd>
            <MemberCell userId={sub.user_id} />
          </dd>
          <dt className="text-fg-2">{t('admin.billing.column_plan')}</dt>
          <dd data-testid="billing.plan">{plan(sub.plan)}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_provider')}</dt>
          <dd data-testid="billing.provider">
            {providerLabel(sub.provider)}
            <EnvironmentBadge environment={sub.environment} />
          </dd>
          <dt className="text-fg-2">{t('admin.billing.provider_reference')}</dt>
          <dd className="font-mono">{sub.provider_subscription_id}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_status')}</dt>
          <dd>
            <StatusCell status={sub.status} />
          </dd>
          {sub.status === 'paused' && sub.paused_reason ? (
            <>
              <dt className="text-fg-2">{t('admin.billing.paused_by')}</dt>
              <dd data-testid="billing.paused_reason">
                {t(`admin.billing.paused_reason_${sub.paused_reason}` as MessageKey)}
              </dd>
            </>
          ) : null}
          <dt className="text-fg-2">{t('admin.billing.column_period_end')}</dt>
          <dd>{formatDayTime(sub.current_period_end)}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_cancel_at_end')}</dt>
          <dd>{t(sub.cancel_at_period_end ? 'admin.billing.yes' : 'admin.billing.no')}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_grace_ends')}</dt>
          <dd>{sub.grace_ends_at ? formatDayTime(sub.grace_ends_at) : '—'}</dd>
          <dt className="text-fg-2">{t('admin.billing.column_scheduled')}</dt>
          <dd data-testid="billing.scheduled">
            {sub.scheduled_plan && sub.scheduled_change_at
              ? t('admin.billing.scheduled_change', {
                  plan: plan(sub.scheduled_plan),
                  at: formatDayTime(sub.scheduled_change_at),
                })
              : '—'}
          </dd>
          <dt className="text-fg-2">{t('admin.billing.column_started')}</dt>
          <dd>{formatDayTime(sub.created_at)}</dd>
        </dl>
      </section>
      <SubscriptionActions subscription={sub} />
      {isStoreBilled(sub.provider) ? (
        <div className="mt-4" data-testid="billing.store_managed">
          <Notice
            tone="info"
            title={t(`admin.billing.store_managed_${sub.provider}` as MessageKey)}
          >
            {t('admin.billing.store_managed_body')}
          </Notice>
        </div>
      ) : null}

      <section className="mt-6" aria-labelledby="billing-timeline">
        <h2 id="billing-timeline" className="mb-2 text-heading-sm">
          {t('admin.billing.timeline')}
        </h2>
        {events.length === 0 ? (
          <p className="text-body-sm text-fg-2">{t('admin.billing.timeline_empty')}</p>
        ) : (
          <ol className="flex flex-col gap-1 text-body-sm" data-testid="billing.timeline">
            {events.map((event, i) => (
              <li key={`${event.occurred_at}-${i}`} data-testid="billing.event">
                <span className="text-fg-2">{formatDayTime(event.occurred_at)}</span>{' '}
                <span className="font-mono">{event.event}</span>
                {event.from_plan || event.to_plan
                  ? ` (${plan(event.from_plan)} → ${plan(event.to_plan)})`
                  : ''}{' '}
                <TrialFlagBadge flag={event.trial_flag} />
                <ReviewFlagBadge flag={event.review_flag} />
              </li>
            ))}
          </ol>
        )}
      </section>

      <section className="mt-6" aria-labelledby="billing-payments">
        <h2 id="billing-payments" className="mb-2 text-heading-sm">
          {t('admin.billing.transactions')}
        </h2>
        {transactions.length === 0 ? (
          <p className="text-body-sm text-fg-2">{t('admin.billing.payments_empty')}</p>
        ) : (
          <ul className="flex flex-col gap-1 text-body-sm" data-testid="billing.payments">
            {transactions.map((item) => (
              <li key={item.id} className="flex flex-wrap items-center gap-2">
                <Link
                  to="/revenue/transactions/$transactionId"
                  params={{ transactionId: item.id }}
                  className="underline"
                >
                  {formatDayTime(item.occurred_at)}
                </Link>
                <span className="font-mono">{item.kind}</span>
                <Money cents={item.amount_usd_cents} />
                {item.proration_credit_usd_cents > 0 ? (
                  <Credit cents={item.proration_credit_usd_cents} />
                ) : null}
                <StatusCell status={item.status} />
                <EnvironmentBadge environment={item.environment} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="mt-6" aria-labelledby="billing-grants">
        <h2 id="billing-grants" className="mb-2 text-heading-sm">
          {t('admin.billing.grants')}
        </h2>
        {grants.length === 0 ? (
          <p className="text-body-sm text-fg-2">{t('admin.billing.grants_empty')}</p>
        ) : (
          <ul className="flex flex-col gap-1 text-body-sm" data-testid="billing.grants">
            {grants.map((grant) => (
              <li key={grant.id}>
                <span className="font-mono">{grant.source}</span> {plan(grant.plan)}{' '}
                <span className="text-fg-2">
                  {formatDayTime(grant.starts_at)} →{' '}
                  {grant.ends_at ? formatDayTime(grant.ends_at) : t('admin.billing.no_end')}
                </span>
                {grant.revoked_at ? (
                  <span className="ml-2 text-error">
                    {t('admin.billing.revoked_at', { at: formatDayTime(grant.revoked_at) })}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="mt-6" aria-labelledby="billing-trial">
        <h2 id="billing-trial" className="mb-2 text-heading-sm">
          {t('admin.billing.trial')}
        </h2>
        <p className="text-body-sm" data-testid="billing.trial">
          {trial
            ? t('admin.billing.trial_window', {
                from: formatDayTime(trial.started_at),
                to: formatDayTime(trial.ends_at),
              }) +
              (trial.converted_at
                ? ` · ${t('admin.billing.trial_converted', { at: formatDayTime(trial.converted_at) })}`
                : '') +
              (trial.cancelled_at
                ? ` · ${t('admin.billing.trial_cancelled', { at: formatDayTime(trial.cancelled_at) })}`
                : '')
            : sub.trial_flag
              ? // P-1203: a flagged store trial has no trial row (TRX-300); the store granted it.
                t('admin.billing.store_trial_flagged', {
                  reason: t(`admin.billing.trial_flag_${sub.trial_flag}` as MessageKey),
                })
              : t('admin.billing.no_trial')}
        </p>
        {lapse_choice ? (
          <p className="mt-2 text-body-sm" data-testid="billing.lapse_choice">
            {t('admin.billing.lapse_choice', {
              role: lapse_choice.to_role ?? '—',
              at: formatDayTime(lapse_choice.created_at),
            })}
          </p>
        ) : null}
      </section>
    </>
  );
}
