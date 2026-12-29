import { Button, Field, Notice, Select, TextInput, useInvalidSubmit } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { createFileRoute } from '@tanstack/react-router';
import { useState, type FormEvent } from 'react';
import { useAdminNames, useHolds } from '../access/rbac-queries';
import {
  ErrorSummary,
  LoadFailed,
  Loading,
  ReasonField,
  SentNotices,
  ViewRequest,
  useSent,
} from '../access/rbac-ui';
import { isStepUpCancelled } from '../auth/step-up';
import { t, type MessageKey } from '../lib/i18n';
import {
  currentPrice,
  emptyPriceDraft,
  startingTrialDays,
  isLower,
  hasTrial,
  isTbd,
  priceBody,
  priceErrors,
  productName,
  productOptions,
  providerOptions,
  TRIAL_DAYS,
  type AdminPrice,
  type PriceDraft,
  type PriceField,
  type PriceProvider,
} from '../lib/plans';
import { ApiError, anyFieldError, fieldErrorsOf, problemMessage, problemOf } from '../lib/problem';
import { centsOf } from '../lib/refunds';
import { Money, providerLabel } from '../revenue/ledger-cells';
import { StoreProductId, intervalLabel } from '../revenue/plan-cells';
import { pricesQuery, useCreatePrice } from '../revenue/plan-queries';
import { PlanTabs } from '../revenue/plan-tabs';
import { PageHeader } from '../shell/page-header';
import { breadcrumbsFor } from '../shell/page-title';
import { useMediaQuery } from '../shell/use-media-query';

// Admin spec A21 `/revenue/prices/new` (MOD-10-ADM-03, P-1209), for `plans.manage`: a new version
// of one product's price on one provider, both chosen from the versions the API lists. The amount
// is typed in dollars and sent once as whole cents (1MM-STD-21 §6); a trial is Premium's only
// (rule 12), 0 to 30 days. No store product id is offered: the API copies the current version's
// (GAP-MOD10-91). Before sending, the current version's amount and store id are shown; a lower
// amount and a "Not set" store id are warnings, never refusals. The request waits for a second
// `plans.manage` holder, behind "Confirm it's you". Editing needs 1024 px, as A31's does.

export const Route = createFileRoute('/revenue/prices/new')({ component: NewPrice });

function NewPrice() {
  const { holds } = useHolds();
  const wide = useMediaQuery('(min-width: 1024px)');
  const query = useQuery(pricesQuery(false));

  const body = (() => {
    if (!holds('plans.manage')) {
      return <Notice tone="info" title={t('admin.plans.not_yours')} />;
    }
    if (!wide) return <Notice title={t('admin.plans.larger_screen')} />;
    if (query.isPending) return <Loading />;
    if (query.isError) {
      return (
        <LoadFailed
          title={t('admin.plans.load_failed')}
          error={query.error}
          onRetry={() => void query.refetch()}
        />
      );
    }
    return <PriceForm prices={query.data.items} />;
  })();

  return (
    <>
      <PageHeader
        title={t('admin.plans.new_title')}
        description={t('admin.plans.new_description')}
        crumbs={breadcrumbsFor('/revenue/prices')}
      />
      <PlanTabs />
      {body}
    </>
  );
}

const FIELD_ID: Record<PriceField, string> = {
  product: 'price-product',
  provider: 'price-provider',
  amount: 'price-amount',
  trial_days: 'price-trial-days',
  reason: 'price-reason',
};
const FIELD_LABEL: Record<PriceField, MessageKey> = {
  product: 'admin.plans.field_product',
  provider: 'admin.plans.field_provider',
  amount: 'admin.plans.field_amount',
  trial_days: 'admin.plans.field_trial_days',
  reason: 'admin.sessions.reason',
};
/** The create body's paths, as the form's fields. */
const SERVER_FIELDS: Partial<Record<string, PriceField>> = {
  product: 'product',
  provider: 'provider',
  amount_usd_cents: 'amount',
  trial_days: 'trial_days',
  reason: 'reason',
};

function PriceForm({ prices }: { prices: readonly AdminPrice[] }) {
  const { me } = useHolds();
  const { admins, allowed: canName } = useAdminNames();
  const [draft, setDraft] = useState<PriceDraft>(emptyPriceDraft);
  const [shown, setShown] = useState(false);
  const [refused, setRefused] = useState<Partial<Record<PriceField, string>>>({});
  const [failure, setFailure] = useState<string>();
  const { sent, add } = useSent();
  const create = useCreatePrice();
  const { focusInvalid } = useInvalidSubmit();

  const products = productOptions(prices);
  const providers = draft.product ? providerOptions(prices, draft.product) : [];
  const current = draft.provider ? currentPrice(prices, draft.product, draft.provider) : undefined;
  // P-1253 (TRX-1027; GAP-MOD10-123): a change to this price already waiting for a second admin.
  const waiting = current?.pending_approval_id ?? null;
  const premium = hasTrial(prices, draft.product);
  const cents = centsOf(draft.amount);
  const errors = priceErrors(draft, premium);
  const approvers = admins.filter(
    (admin) => admin.status === 'active' && admin.id !== me?.admin.id,
  );

  const set = (patch: Partial<PriceDraft>) => {
    setDraft((now) => ({ ...now, ...patch }));
    setRefused({});
  };
  const errorOf = (field: PriceField) => {
    const found = errors.find((error) => error.field === field);
    if (shown && found) return t(found.message, TRIAL_DAYS);
    return refused[field];
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    setShown(true);
    setFailure(undefined);
    if (waiting) return;
    if (errors.length > 0) {
      focusInvalid();
      return;
    }
    create
      .run(priceBody(draft, premium))
      .then((request) => {
        add([request]);
        // The request is sent for approval (202); the form starts empty, so a second press cannot
        // send it again.
        setDraft(emptyPriceDraft());
        setShown(false);
      })
      .catch((error: unknown) => {
        if (isStepUpCancelled(error)) return;
        if (error instanceof ApiError && error.problem.status === 0) {
          setFailure(t('admin.billing.no_answer'));
          return;
        }
        const problem = problemOf(error);
        const fields = fieldErrorsOf<PriceField>(problem, SERVER_FIELDS, (field) =>
          t(FIELD_LABEL[field]),
        );
        if (anyFieldError(fields)) {
          setRefused(fields);
          return;
        }
        setFailure(problemMessage(problem));
      });
  };

  const summary = shown
    ? errors.map((error) => ({
        id: FIELD_ID[error.field],
        message: t(error.message, TRIAL_DAYS),
      }))
    : [];

  return (
    <>
      <SentNotices sent={sent} />
      <p className="mb-4 text-body-sm text-fg-2" data-testid="plans.four_eyes">
        {t('admin.plans.approval_note')}
      </p>
      <form noValidate onSubmit={submit} className="grid max-w-xl gap-4" data-testid="plans.form">
        <ErrorSummary errors={summary} focused />
        <Field
          id={FIELD_ID.product}
          label={t(FIELD_LABEL.product)}
          requirement={t('admin.common.required')}
          required
          error={errorOf('product')}
        >
          {(control) => (
            <Select
              {...control}
              value={draft.product}
              onChange={(event) =>
                set({ product: event.target.value, provider: '', trialDays: '0' })
              }
              data-testid="plans.field_product"
            >
              <option value="">{t('admin.plans.choose_product')}</option>
              {products.map((product) => (
                <option key={product} value={product}>
                  {productName(product)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field
          id={FIELD_ID.provider}
          label={t(FIELD_LABEL.provider)}
          requirement={t('admin.common.required')}
          required
          error={errorOf('provider')}
        >
          {(control) => (
            <Select
              {...control}
              value={draft.provider}
              disabled={draft.product === ''}
              onChange={(event) => {
                const provider = event.target.value as PriceProvider | '';
                // The trial starts from the current version's, never silently from 0.
                set({
                  provider,
                  trialDays: startingTrialDays(
                    provider ? currentPrice(prices, draft.product, provider) : undefined,
                  ),
                });
              }}
              data-testid="plans.field_provider"
            >
              <option value="">{t('admin.plans.choose_provider')}</option>
              {providers.map((provider) => (
                <option key={provider} value={provider}>
                  {providerLabel(provider)}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field
          id={FIELD_ID.amount}
          label={t(FIELD_LABEL.amount)}
          hint={t('admin.plans.amount_hint')}
          requirement={t('admin.common.required')}
          required
          error={errorOf('amount')}
        >
          {(control) => (
            <TextInput
              {...control}
              inputMode="decimal"
              autoComplete="off"
              value={draft.amount}
              onChange={(event) => set({ amount: event.target.value })}
              data-testid="plans.field_amount"
            />
          )}
        </Field>
        {premium ? (
          <Field
            id={FIELD_ID.trial_days}
            label={t(FIELD_LABEL.trial_days)}
            hint={t('admin.plans.trial_days_hint', { min: TRIAL_DAYS.min, max: TRIAL_DAYS.max })}
            requirement={t('admin.common.required')}
            required
            error={errorOf('trial_days')}
          >
            {(control) => (
              <TextInput
                {...control}
                inputMode="numeric"
                autoComplete="off"
                value={draft.trialDays}
                onChange={(event) => set({ trialDays: event.target.value })}
                data-testid="plans.field_trial_days"
              />
            )}
          </Field>
        ) : null}
        {canName ? (
          <Field
            id="price-approver"
            label={t('admin.plans.field_approver')}
            hint={t('admin.plans.approver_hint')}
          >
            {(control) => (
              <Select
                {...control}
                value={draft.approverId}
                onChange={(event) => set({ approverId: event.target.value })}
                data-testid="plans.field_approver"
              >
                <option value="">{t('admin.plans.approver_any')}</option>
                {approvers.map((admin) => (
                  <option key={admin.id} value={admin.id}>
                    {admin.display_name}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        ) : null}
        <ReasonField
          id={FIELD_ID.reason}
          value={draft.reason}
          onChange={(reason) => set({ reason })}
          error={errorOf('reason')}
        />
        <Checklist draft={draft} current={current} cents={cents} trial={premium} />
        {waiting ? (
          <div data-testid="plans.price_waiting">
            <Notice tone="info" title={t('admin.plans.price_waiting_title')}>
              <p>{t('admin.plans.waiting_body')}</p>
              <ViewRequest id={waiting} />
            </Notice>
          </div>
        ) : null}
        {failure ? (
          <div data-testid="plans.refusal">
            <Notice tone="error" title={failure} />
          </div>
        ) : null}
        <div>
          <Button
            type="submit"
            loading={create.busy}
            disabled={waiting !== null}
            data-testid="plans.send"
          >
            {t('admin.plans.send')}
          </Button>
        </div>
      </form>
    </>
  );
}

/**
 * The pre-submit checklist: what the new version replaces (the current amount and store id),
 * what it will be, and the two warnings (a lower amount; a store id still "Not set").
 */
function Checklist({
  draft,
  current,
  cents,
  trial,
}: {
  draft: PriceDraft;
  current: AdminPrice | undefined;
  cents: number | undefined;
  /** A Premium product (rule 12): its current trial days are shown too. */
  trial: boolean;
}) {
  if (draft.product === '' || draft.provider === '') return null;
  return (
    <section
      aria-label={t('admin.plans.checklist')}
      className="rounded-md border border-border p-4"
      data-testid="plans.checklist"
    >
      <h2 className="mb-2 text-body font-bold">{t('admin.plans.checklist')}</h2>
      {current ? (
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-body-sm">
          <dt className="text-fg-2">{t('admin.plans.current_version')}</dt>
          <dd className="tabular-nums">{current.version}</dd>
          <dt className="text-fg-2">{t('admin.plans.current_amount')}</dt>
          <dd>
            <Money cents={current.amount_usd_cents} testId="plans.current_amount" />
          </dd>
          <dt className="text-fg-2">{t('admin.plans.column_interval')}</dt>
          <dd>{intervalLabel(current.interval)}</dd>
          {trial ? (
            <>
              <dt className="text-fg-2">{t('admin.plans.current_trial_days')}</dt>
              <dd className="tabular-nums" data-testid="plans.current_trial_days">
                {current.trial_days}
              </dd>
            </>
          ) : null}
          <dt className="text-fg-2">{t('admin.plans.current_store_id')}</dt>
          <dd data-testid="plans.current_store_id">
            <StoreProductId id={current.provider_product_id} />
          </dd>
          <dt className="text-fg-2">{t('admin.plans.new_amount')}</dt>
          <dd>
            {cents !== undefined && cents > 0 ? (
              <Money cents={cents} testId="plans.new_amount" />
            ) : (
              '—'
            )}
          </dd>
        </dl>
      ) : (
        <p className="text-body-sm text-fg-2">{t('admin.plans.no_current')}</p>
      )}
      <p className="mt-2 text-body-sm text-fg-2">{t('admin.plans.store_id_copied')}</p>
      {isLower(cents, current) ? (
        <div className="mt-3" data-testid="plans.lower_warning">
          <Notice tone="warning" title={t('admin.plans.lower_warning')} />
        </div>
      ) : null}
      {current && isTbd(current.provider_product_id) ? (
        <div className="mt-3" data-testid="plans.tbd_warning">
          <Notice tone="warning" title={t('admin.plans.tbd_warning')} />
        </div>
      ) : null}
    </section>
  );
}
