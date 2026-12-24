import { Button, StatusBadge } from '@1minitman/ui-web';
import { formatDayTime } from '../auth/format';
import type { AdminCaseDetail } from '../lib/case-decide';
import { t, type MessageKey } from '../lib/i18n';
import { useCaseWatch } from './case-decide';

// A14's case record beside the decision (MOD-09-ADM-01b, P-0789): automatic decision and QA
// sampling flags, the subject's sanction history (newest first, at most 50, as the API gives it),
// the watchers with watch / stop watching (cases.read), the age check's state and the QA verdict.
// Requesting or deciding an age check and the QA form are other tasks (coordinator, 21 Dec 2026).

const actionLabel = (action: string) => t(`admin.case_record.action_${action}` as MessageKey);

export function CaseFlags({ item }: { item: AdminCaseDetail }) {
  if (!item.auto_decided && !item.sampled_for_qa) return null;
  return (
    <p className="mt-2 flex gap-2" data-testid="case_record.flags">
      {item.auto_decided ? (
        <span data-testid="case_record.auto_decided">
          <StatusBadge tone="info">{t('admin.case_record.auto_decided')}</StatusBadge>
        </span>
      ) : null}
      {item.sampled_for_qa ? (
        <span data-testid="case_record.sampled">
          <StatusBadge tone="neutral">{t('admin.case_record.sampled_for_qa')}</StatusBadge>
        </span>
      ) : null}
    </p>
  );
}

export function CaseRecord({ item }: { item: AdminCaseDetail }) {
  const watch = useCaseWatch(item.id);
  return (
    <div className="mt-4 grid gap-4 lg:grid-cols-2">
      <section
        aria-labelledby="case-history-heading"
        className="rounded-md border border-border p-4"
        data-testid="case_record.history"
      >
        <h2 id="case-history-heading" className="mb-2 text-heading-sm font-bold">
          {t('admin.case_record.history')}
        </h2>
        {item.history.length === 0 ? (
          <p className="text-body-sm text-fg-2" data-testid="case_record.history_empty">
            {t('admin.case_record.history_empty')}
          </p>
        ) : (
          <ol className="flex flex-col gap-2 text-body-sm">
            {item.history.map((entry) => (
              <li key={entry.id} data-testid="case_record.history_item">
                <span className="font-bold">{actionLabel(entry.action)}</span>
                <span className="ml-2 font-mono">{entry.reason_code}</span>
                <span className="ml-2 text-fg-2">
                  {entry.admin ? entry.admin.display_name : t('admin.case_record.automatic')}
                  {' · '}
                  {formatDayTime(entry.created_at)}
                </span>
                {entry.expires_at ? (
                  <span className="ml-2 text-fg-2">
                    {t('admin.case_record.until', { at: formatDayTime(entry.expires_at) })}
                  </span>
                ) : null}
                {entry.reverses_action_id ? (
                  <span className="ml-2 text-fg-2">{t('admin.case_record.reverses')}</span>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </section>
      <div className="flex flex-col gap-4">
        <section
          aria-labelledby="case-watchers-heading"
          className="rounded-md border border-border p-4"
          data-testid="case_record.watchers"
        >
          <div className="mb-2 flex items-center justify-between gap-2">
            <h2 id="case-watchers-heading" className="text-heading-sm font-bold">
              {t('admin.case_record.watchers')}
            </h2>
            <Button
              variant="secondary"
              loading={watch.busy}
              onClick={() => void watch.toggle(item.watching)}
              data-testid="case_record.watch"
            >
              {t(item.watching ? 'admin.case_decide.unwatch' : 'admin.case_decide.watch')}
            </Button>
          </div>
          <p className="text-body-sm" data-testid="case_record.watcher_names">
            {item.watchers.length === 0
              ? t('admin.case_record.no_watchers')
              : item.watchers.map((watcher) => watcher.display_name).join(', ')}
          </p>
          <p className="mt-1 text-body-sm text-fg-2">{t('admin.case_record.watch_hint')}</p>
        </section>
        {item.age_check ? (
          <section
            aria-labelledby="case-age-heading"
            className="rounded-md border border-border p-4 text-body-sm"
            data-testid="case_record.age_check"
          >
            <h2 id="case-age-heading" className="mb-2 text-heading-sm font-bold">
              {t('admin.case_record.age_check')}
            </h2>
            <p>
              {t(`admin.case_record.age_${item.age_check.status}` as MessageKey)}
              {item.age_check.due_at && item.age_check.status === 'open'
                ? ` · ${t('admin.case_record.age_due', { at: formatDayTime(item.age_check.due_at) })}`
                : ''}
            </p>
            <p className="text-fg-2">
              {item.age_check.submitted_at
                ? t('admin.case_record.age_submitted', {
                    at: formatDayTime(item.age_check.submitted_at),
                  })
                : t('admin.case_record.age_not_submitted')}
            </p>
            {item.age_check.decided_by && item.age_check.decided_at ? (
              <p className="text-fg-2">
                {t('admin.case_record.age_decided', {
                  name: item.age_check.decided_by.display_name,
                  at: formatDayTime(item.age_check.decided_at),
                })}
              </p>
            ) : null}
          </section>
        ) : null}
        {item.qa ? (
          <section
            aria-labelledby="case-qa-heading"
            className="rounded-md border border-border p-4 text-body-sm"
            data-testid="case_record.qa"
          >
            <h2 id="case-qa-heading" className="mb-2 text-heading-sm font-bold">
              {t('admin.case_record.qa')}
            </h2>
            <p>
              {t(
                item.qa.verdict === 'agree'
                  ? 'admin.case_record.qa_agree'
                  : 'admin.case_record.qa_disagree',
              )}
              {' · '}
              {item.qa.by ? item.qa.by.display_name : t('admin.case_record.automatic')}
              {' · '}
              {formatDayTime(item.qa.at)}
            </p>
            {item.qa.reason ? <p className="mt-1 whitespace-pre-wrap">{item.qa.reason}</p> : null}
          </section>
        ) : null}
      </div>
    </div>
  );
}
