import type { StatusForm, StatusTone } from '@1minitman/ui-web';
import { t } from './i18n';

/*
 * An account deletion's state as staff read it (P-1417, TRX-1192), shared by A10's data-requests
 * tab and A36's Deletions tab. P-1406: an executed deletion has erased the member's rows, but the
 * storage objects are deleted afterwards (`retention.purge` retries a failure); it is complete
 * only once `objects_pending` is 0. So an executed row with objects left reads "erasing", and a
 * row whose status or count is not understood is never called complete: it shows the status as
 * the API sent it.
 */
export type DeletionState = 'scheduled' | 'cancelled' | 'failed' | 'erasing' | 'complete';

export interface DeletionView {
  /** Null when the row is not understood: the label is then the status as sent. */
  state: DeletionState | null;
  tone: StatusTone;
  /** The shape of a neutral state (admin spec A01): pending is dashed, closed is soft. */
  form: StatusForm;
  label: string;
}

const BADGE: Record<DeletionState, { tone: StatusTone; form: StatusForm }> = {
  scheduled: { tone: 'neutral', form: 'dashed' },
  cancelled: { tone: 'neutral', form: 'soft' },
  failed: { tone: 'error', form: 'outline' },
  erasing: { tone: 'warning', form: 'outline' },
  complete: { tone: 'success', form: 'outline' },
};

const count = (value: unknown): number | null =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;

/** The state of one deletion row: `status` and, once executed, `objects_pending`. */
export const deletionStateOf = (row: {
  status?: unknown;
  objects_pending?: unknown;
}): DeletionState | null => {
  switch (row.status) {
    case 'scheduled':
    case 'cancelled':
    case 'failed':
      return row.status;
    case 'executed': {
      const pending = count(row.objects_pending);
      if (pending === null) return null;
      return pending === 0 ? 'complete' : 'erasing';
    }
    default:
      return null;
  }
};

/** The badge for one deletion row. */
export const deletionView = (row: {
  status?: unknown;
  objects_pending?: unknown;
}): DeletionView => {
  const state = deletionStateOf(row);
  if (state === null) {
    return {
      state,
      tone: 'neutral',
      form: 'outline',
      label: typeof row.status === 'string' ? row.status : '—',
    };
  }
  const label =
    state === 'erasing'
      ? t('admin.deletions.state_erasing', { count: count(row.objects_pending) ?? 0 })
      : t(`admin.deletions.state_${state}`);
  return { state, ...BADGE[state], label };
};
