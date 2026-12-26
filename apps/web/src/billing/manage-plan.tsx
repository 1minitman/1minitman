import { Button, Checkbox, Notice, Spinner } from '@1minitman/ui-web';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { attemptKey } from '../lib/billing';
import { dayOf, isHttpsUrl } from '../lib/billing-account';
import {
  keepApplied,
  cancelApplied,
  cancelBody,
  CANCEL_REASONS,
  downgradeDateOf,
  manageOf,
  manageRefusalKey,
  SETTLE_EVERY_MS,
  SETTLE_FOR_MS,
  type CancelReason,
} from '../lib/billing-manage';
import { lookup, t } from '../lib/i18n';
import {
  ApiError,
  call,
  problemMessage,
  problemOf,
  retryUnlessRefused,
  type ApiProblem,
} from '../lib/problem';
import { billingQuery } from './plan-card';

// MOD-10-WEB-02b (P-0907; TRX-682): BL3 and the web plan's own actions, behind
// `payments.flutterwave_web` (home), for a web-billed plan only. "Before you go" reuses mobile's
// BL3 copy (`billing.cancel.*`, P-0899): the reasons as checkboxes (any that fit), Keep plan, for
// Gold the switch to Premium with the downgrade preview, and Cancel (202; BL1 is read again until
// its banner shows the cancel). In grace, the failed renewal is paid again with a card.

const tabStore = () => (typeof sessionStorage === 'undefined' ? undefined : sessionStorage);

const Refusal = ({ problem, testId }: { problem: ApiProblem; testId: string }) => {
  const key = manageRefusalKey(problem.reason);
  return (
    <div data-testid={testId}>
      <Notice tone="error" title={key ? t(key) : problemMessage(problem)} />
    </div>
  );
};

const planName = (plan: 'free' | 'premium' | 'gold') => t(`plan.${plan}`);

/** One Idempotency-Key per action for this view: a double click or a retry reuses it. */
const useActionKey = () => useState(() => crypto.randomUUID())[0];

export const ManagePlan = () => {
  const queryClient = useQueryClient();
  const billing = useQuery(billingQuery);
  const manage = manageOf(billing.data);
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<CancelReason[]>([]);
  // After a 202 (the cancel, or P-0936's undo), BL1 is read again until it shows the change.
  const [settle, setSettle] = useState<{ until: number; kind: 'cancel' | 'keep' } | null>(null);
  // The cancel's key is kept for retries of the same body; changing the reasons after a refused
  // cancel is a new request, so it gets a new key (review of #906: else 409 idempotency_key_reused).
  const [cancelKey, setCancelKey] = useState(() => crypto.randomUUID());
  const lowerKey = useActionKey();
  // P-0942: renewed when a later cancel succeeds, so a second Keep in this view is a new request.
  const [keepKey, setKeepKey] = useState(() => crypto.randomUUID());

  const lowerPreview = useQuery({
    queryKey: ['proration-preview', 'premium'],
    enabled: open && manage?.lowerPlan === 'premium',
    retry: retryUnlessRefused,
    queryFn: () =>
      call(
        api.GET('/v1/billing/proration-preview', { params: { query: { plan: 'premium' } } }),
      ) as Promise<{ kind: 'upgrade' | 'downgrade'; effective_at: string | null }>,
  });
  const lower = useMutation({
    mutationFn: () =>
      call(
        api.POST('/v1/billing/flutterwave/subscription/change', {
          params: { header: { 'idempotency-key': lowerKey } },
          body: { plan: 'premium' },
        }),
      ),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: billingQuery.queryKey }),
  });
  // P-0936 (TRX-711): undo the cancel or the scheduled downgrade (P-0935's route, 202).
  const keep = useMutation({
    mutationFn: () =>
      call(
        api.POST('/v1/billing/flutterwave/subscription/resume', {
          params: { header: { 'idempotency-key': keepKey } },
        }),
      ),
    onSuccess: () => setSettle({ until: Date.now() + SETTLE_FOR_MS, kind: 'keep' }),
  });
  const cancel = useMutation({
    mutationFn: () =>
      call(
        api.POST('/v1/billing/flutterwave/subscription/cancel', {
          params: { header: { 'idempotency-key': cancelKey } },
          body: cancelBody(chosen),
        }),
      ),
    onSuccess: () => {
      // P-0942 (review of #912): a cancel after Keep clears "Done. Your plan renews…".
      keep.reset();
      setKeepKey(crypto.randomUUID());
      // Closed, so a later Keep leaves "Cancel my plan" to open it again, not the panel.
      setOpen(false);
      setSettle({ until: Date.now() + SETTLE_FOR_MS, kind: 'cancel' });
    },
  });

  const retry = useMutation({
    mutationFn: async () => {
      const plan = billing.data?.subscription?.plan ?? 'premium';
      const started = await call(
        api.POST('/v1/billing/flutterwave/subscription/payment-method', {
          params: {
            header: {
              'idempotency-key': attemptKey(tabStore(), () => crypto.randomUUID(), plan),
            },
          },
        }),
      );
      // Only an https link leaves the app (P-0904).
      if (!isHttpsUrl(started.checkout_url)) {
        throw new ApiError({ status: 200, reason: 'bad_response' });
      }
      return started.checkout_url;
    },
    onSuccess: (url) => window.location.assign(url),
  });

  // After the 202, BL1 is read again every 5 s for up to a minute until it shows the change.
  const applied = settle?.kind === 'keep' ? keepApplied(billing.data) : cancelApplied(billing.data);
  useEffect(() => {
    if (settle === null || applied) return undefined;
    const timer = setInterval(() => {
      if (Date.now() >= settle.until) {
        setSettle(null);
        return;
      }
      void queryClient.invalidateQueries({ queryKey: billingQuery.queryKey });
    }, SETTLE_EVERY_MS);
    return () => clearInterval(timer);
  }, [settle, applied, queryClient]);

  if (!manage) return null;
  const downgradeOn = downgradeDateOf(lowerPreview.data);
  const lowered = lower.data?.kind === 'downgrade' ? lower.data : null;

  return (
    <section aria-labelledby="manage-title" className="flex flex-col gap-3" data-testid="manage">
      <h2 id="manage-title" className="text-h3 font-bold">
        {t('web.billing.manage.title')}
      </h2>

      {/* P-1080 (TRX-856): kept, cancelled and lowered are the answers to the member's own
          press, so they are `live` (a Notice is not a live region by default). */}
      {keep.data ? (
        <div data-testid="manage.kept">
          <Notice
            tone="info"
            live
            title={t('web.billing.manage.kept', { date: dayOf(keep.data.renews_at) })}
          />
        </div>
      ) : manage.keep ? (
        <div className="flex flex-col gap-2" data-testid="manage.keep">
          <p className="text-fg-2">{t('web.billing.manage.keepNote')}</p>
          {keep.error ? (
            <Refusal problem={problemOf(keep.error)} testId="manage.keepProblem" />
          ) : null}
          <Button
            loading={keep.isPending}
            data-testid="manage.keepPlan"
            onClick={() =>
              keep.mutate(undefined, {
                // P-0942: the other way round too, a Keep after a cancel clears "Cancelled…" and
                // lets the member cancel again with a new request.
                onSuccess: () => {
                  cancel.reset();
                  setCancelKey(crypto.randomUUID());
                },
              })
            }
          >
            {t('web.billing.manage.keepPlan')}
          </Button>
        </div>
      ) : null}

      {manage.retryCard ? (
        <div className="flex flex-col gap-2" data-testid="manage.retry">
          <p className="text-fg-2">{t('web.billing.manage.retry')}</p>
          {retry.error ? (
            <Refusal problem={problemOf(retry.error)} testId="manage.retryProblem" />
          ) : null}
          <Button
            loading={retry.isPending || retry.isSuccess}
            data-testid="manage.retryButton"
            onClick={() => retry.mutate()}
          >
            {t('web.billing.manage.retryButton')}
          </Button>
        </div>
      ) : null}

      {cancel.data ? (
        <div data-testid="manage.cancelled">
          <Notice
            tone="info"
            live
            title={t('web.billing.manage.cancelled', { date: dayOf(cancel.data.ends_at) })}
          />
        </div>
      ) : null}

      {lowered?.effective_at ? (
        <div data-testid="manage.lowered">
          <Notice
            tone="info"
            live
            title={t('web.billing.manage.lowerDone', {
              plan: planName('premium'),
              date: dayOf(lowered.effective_at),
            })}
          />
        </div>
      ) : null}

      {manage.cancel && !cancel.data && !lowered && !open ? (
        <Button variant="secondary" data-testid="manage.open" onClick={() => setOpen(true)}>
          {t('web.billing.manage.open')}
        </Button>
      ) : null}

      {manage.cancel && !cancel.data && !lowered && open ? (
        <div className="flex flex-col gap-3" data-testid="manage.beforeYouGo">
          <h3 className="text-body font-bold">{t('billing.cancel.title')}</h3>
          <fieldset className="flex flex-col gap-1">
            <legend className="text-fg-2">{t('billing.cancel.why')}</legend>
            {CANCEL_REASONS.map((reason) => (
              <label key={reason} className="flex items-center gap-2.5">
                <Checkbox
                  checked={chosen.includes(reason)}
                  onChange={() => {
                    setChosen((now) =>
                      now.includes(reason) ? now.filter((r) => r !== reason) : [...now, reason],
                    );
                    if (cancel.isError) {
                      setCancelKey(crypto.randomUUID());
                      cancel.reset();
                    }
                  }}
                  data-testid={`manage.reason.${reason}`}
                />
                <span>{lookup(`billing.cancel.reason.${reason}`) ?? reason}</span>
              </label>
            ))}
          </fieldset>

          {manage.lowerPlan ? (
            <div className="flex flex-col gap-2" data-testid="manage.lower">
              {lowerPreview.isPending ? <Spinner /> : null}
              {lowerPreview.error ? (
                <Refusal problem={problemOf(lowerPreview.error)} testId="manage.lowerProblem" />
              ) : null}
              {downgradeOn ? (
                <>
                  <p className="text-fg-2" data-testid="manage.lowerWhen">
                    {t('web.billing.manage.lower', {
                      plan: planName('premium'),
                      date: dayOf(downgradeOn),
                    })}
                  </p>
                  {lower.error ? (
                    <Refusal problem={problemOf(lower.error)} testId="manage.lowerProblem" />
                  ) : null}
                  <Button
                    variant="secondary"
                    loading={lower.isPending}
                    data-testid="manage.lowerConfirm"
                    onClick={() => lower.mutate()}
                  >
                    {t('web.billing.manage.lowerConfirm', { plan: planName('premium') })}
                  </Button>
                </>
              ) : null}
            </div>
          ) : null}

          {cancel.error ? (
            <Refusal problem={problemOf(cancel.error)} testId="manage.cancelProblem" />
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button data-testid="manage.keep" onClick={() => setOpen(false)}>
              {t('billing.cancel.keep')}
            </Button>
            <Button
              variant="secondary"
              loading={cancel.isPending}
              data-testid="manage.cancel"
              onClick={() => cancel.mutate()}
            >
              {t('web.billing.manage.cancel')}
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
};
