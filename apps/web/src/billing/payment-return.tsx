import { Button, Notice, Spinner } from '@1minitman/ui-web';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Frame } from '../auth/frame';
import { api } from '../lib/api';
import {
  forgetAttempt,
  paying,
  nextReturnState,
  POLL_EVERY_MS,
  returnReference,
  type ReturnState,
} from '../lib/billing';
import { t } from '../lib/i18n';
import { problemMessage } from '../lib/problem';

// MOD-10-WEB-01a (P-0903; TRX-678): where Flutterwave sends the member back. The page asks
// `GET /v1/billing/flutterwave/verify` with our own `tx_ref` every two seconds, for up to a
// minute (GAP-MOD10-26), and never trusts the query's `status`.

const tabStore = () => (typeof sessionStorage === 'undefined' ? undefined : sessionStorage);

export const PaymentReturn = ({ search, home }: { search: string; home: () => void }) => {
  const txRef = returnReference(search);
  const [state, setState] = useState<ReturnState>(() =>
    txRef ? { kind: 'confirming', since: Date.now() } : { kind: 'notFound' },
  );
  const live = useRef(true);
  // P-0905: what the tab was paying for (verify answers only a status), read once.
  const [purchase] = useState(() => paying(tabStore()));

  const ask = useCallback(async () => {
    if (!txRef) return;
    const answer = await api
      .GET('/v1/billing/flutterwave/verify', { params: { query: { tx_ref: txRef } } })
      .catch(() => undefined);
    if (!live.current) return;
    const status = answer?.data?.status ?? null;
    setState((current) =>
      nextReturnState(current, { httpStatus: answer?.response.status ?? 0, status }, Date.now()),
    );
  }, [txRef]);

  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  useEffect(() => {
    if (state.kind !== 'confirming') return;
    void ask();
    const timer = setInterval(() => void ask(), POLL_EVERY_MS);
    return () => clearInterval(timer);
  }, [state.kind, ask]);

  // A declined payment starts a new attempt: the next Pay asks for a new link.
  useEffect(() => {
    if (state.kind === 'declined' || state.kind === 'paid') forgetAttempt(tabStore());
  }, [state.kind]);

  return (
    <Frame title={t('web.billing.return.title')} step="billingReturn" data-testid="return">
      {state.kind === 'confirming' ? (
        <div className="flex items-center gap-3" aria-live="polite" data-testid="return.confirming">
          <Spinner />
          <span>{t('web.billing.return.confirming')}</span>
        </div>
      ) : null}
      {/* P-1080 (TRX-856): slow, paid and not found replace "Confirming…" when a check answers,
          so each is `live` (a Notice is not a live region by default). */}
      {state.kind === 'slow' ? (
        <>
          <div data-testid="return.slow">
            <Notice tone="info" live title={t('web.billing.return.slow')} />
          </div>
          <Button
            variant="secondary"
            data-testid="return.checkAgain"
            onClick={() => setState({ kind: 'confirming', since: Date.now() })}
          >
            {t('web.billing.return.checkAgain')}
          </Button>
        </>
      ) : null}
      {state.kind === 'paid' ? (
        <div data-testid="return.paid">
          <Notice
            tone="success"
            live
            title={
              purchase === 'badge'
                ? t('web.billing.return.paid')
                : t('web.billing.return.paidPlan', { plan: t(`plan.${purchase}`) })
            }
          />
        </div>
      ) : null}
      {state.kind === 'declined' ? (
        <div data-testid="return.declined">
          <Notice tone="error" title={t('web.billing.return.declined')} />
        </div>
      ) : null}
      {state.kind === 'notFound' ? (
        <div data-testid="return.notFound">
          <Notice tone="warning" live title={t('web.billing.return.notFound')} />
        </div>
      ) : null}
      {state.kind === 'error' ? (
        <>
          <Notice tone="error" title={problemMessage({ status: 0, reason: 'no_connection' })} />
          <Button
            variant="secondary"
            onClick={() => setState({ kind: 'confirming', since: Date.now() })}
          >
            {t('web.billing.return.checkAgain')}
          </Button>
        </>
      ) : null}
      {state.kind !== 'confirming' ? (
        <Button
          variant={state.kind === 'declined' ? 'primary' : 'secondary'}
          data-testid="return.home"
          onClick={home}
        >
          {state.kind === 'declined'
            ? t('web.billing.return.tryAgain')
            : t('web.billing.return.home')}
        </Button>
      ) : null}
    </Frame>
  );
};
