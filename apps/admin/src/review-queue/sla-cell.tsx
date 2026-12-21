import { SlaTimer, StatusBadge, type SlaState } from '@1minitman/ui-web';
import { t } from '../lib/i18n';

// A queue row's SLA (P-0788; shared by the review queues): the countdown to `sla_due_at`, and the
// "Overdue" mark taken from the API's own `overdue` flag, so the browser's clock never decides
// whether a case is late (coordinator, 21 Dec 2026). The countdown's words follow the clock.

const label = (state: SlaState, minutes: number) => {
  const time =
    minutes >= 60
      ? t('admin.queue.sla_hours', { hours: Math.floor(minutes / 60), minutes: minutes % 60 })
      : t('admin.queue.sla_minutes', { minutes });
  return state === 'overdue'
    ? t('admin.queue.sla_overdue_by', { time })
    : t('admin.queue.sla_due_in', { time });
};

export function SlaCell({ dueAt, overdue }: { dueAt: string; overdue: boolean }) {
  return (
    <span className="inline-flex flex-col items-start gap-1" data-testid="queue.sla">
      {overdue ? (
        <span data-testid="queue.overdue">
          <StatusBadge tone="error">{t('admin.queue.overdue')}</StatusBadge>
        </span>
      ) : null}
      <SlaTimer dueAt={new Date(dueAt)} formatLabel={label} />
    </span>
  );
}
