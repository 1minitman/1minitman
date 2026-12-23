import { Notice, StatusBadge } from '@1minitman/ui-web';
import { formatDayTime } from '../auth/format';
import { suggestionApplies, usdFromCents, type AdminCaseDetail } from '../lib/case-decide';
import { t, type MessageKey } from '../lib/i18n';

// A14's chargeback review case (MOD-10 rule 23, P-0870; P-0872, coordinator rulings of
// 23 Dec 2026): the lost dispute's ids, amount, status and close time, never card data (the
// contract carries none); and what the case suggests, a restriction with reason `chargeback`,
// which nothing applies: a moderator confirms it through the decide panel, or dismisses the case.
// A dispute no longer lost (won, closed) says the suggestion no longer applies (Q3). The ids are
// plain text: no A20 dispute screen exists to link to yet.

export function ChargebackBlock({ item }: { item: AdminCaseDetail }) {
  const dispute = item.dispute;
  if (!dispute) return null;
  const applies = suggestionApplies(item);
  return (
    <section
      aria-labelledby="case-chargeback-heading"
      className="mt-4 rounded-md border border-border p-4"
      data-testid="case.chargeback"
    >
      <h2 id="case-chargeback-heading" className="mb-3 text-heading-sm">
        {t('admin.cases.chargeback')}
      </h2>
      <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-2 text-body-sm">
        <dt className="text-fg-2">{t('admin.cases.chargeback_dispute')}</dt>
        <dd className="font-mono" data-testid="case.chargeback.dispute">
          {dispute.provider_dispute_id}
        </dd>
        <dt className="text-fg-2">{t('admin.cases.chargeback_payment')}</dt>
        <dd className="font-mono" data-testid="case.chargeback.payment">
          {dispute.transaction_id}
        </dd>
        <dt className="text-fg-2">{t('admin.cases.chargeback_amount')}</dt>
        <dd className="font-mono" data-testid="case.chargeback.amount">
          {usdFromCents(dispute.amount_usd_cents)}
        </dd>
        <dt className="text-fg-2">{t('admin.cases.chargeback_status')}</dt>
        <dd data-testid="case.chargeback.status">
          <StatusBadge tone={dispute.status === 'lost' ? 'error' : 'neutral'}>
            {t(`admin.cases.dispute_${dispute.status}` as MessageKey)}
          </StatusBadge>
        </dd>
        <dt className="text-fg-2">{t('admin.cases.chargeback_closed')}</dt>
        <dd data-testid="case.chargeback.closed">
          {dispute.closed_at ? formatDayTime(dispute.closed_at) : t('admin.cases.not_closed')}
        </dd>
      </dl>
      {item.suggestion ? (
        <div className="mt-4" data-testid="case.suggestion">
          <h3 className="mb-1 text-body-sm font-bold">{t('admin.cases.suggested_action')}</h3>
          <p className="text-body-sm" data-testid="case.suggestion.text">
            {t('admin.cases.suggestion_restrict', { code: item.suggestion.reason_code })}
          </p>
          <p className="mt-1 text-caption text-fg-2">{t('admin.cases.suggestion_note')}</p>
          {applies ? null : (
            <div className="mt-2" data-testid="case.suggestion.stale">
              <Notice tone="warning" title={t('admin.cases.suggestion_stale_title')}>
                {t('admin.cases.suggestion_stale_body', {
                  status: t(`admin.cases.dispute_${dispute.status}` as MessageKey),
                })}
              </Notice>
            </div>
          )}
        </div>
      ) : null}
    </section>
  );
}
