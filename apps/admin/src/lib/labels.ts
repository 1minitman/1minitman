import type {
  ChartProps,
  DataTableProps,
  DateRangeFilterProps,
  ErrorStateProps,
  JsonDiffProps,
  MediaViewerProps,
  SlaState,
  StepUpDialogProps,
  VoiceNoteProps,
} from '@1minitman/ui-web';
import type { RowData } from '@tanstack/react-table';
import { t } from './i18n';

/**
 * The fixed labels the shared components need, read from the catalogue in one place so every
 * console screen words them the same way. Components carry no text of their own.
 */
export const errorStateLabels = (): ErrorStateProps['labels'] => ({
  requestId: t('admin.common.request_id'),
  copyRequestId: t('admin.common.copy_request_id'),
  copied: t('admin.common.copied'),
  retry: t('admin.common.retry'),
});

export const dataTableLabels = <TRow extends RowData>(
  pageSize: number,
): DataTableProps<TRow>['labels'] => ({
  selectAllOnPage: t('admin.common.select_all_on_page', { count: pageSize }),
  selectRow: (row) => t('admin.common.select_row', { row }),
  columns: t('admin.common.columns'),
  sortBy: (column) => t('admin.common.sort_by', { column }),
  actions: t('admin.common.actions'),
  previous: t('admin.common.previous'),
  next: t('admin.common.next'),
  pager: t('admin.common.pages'),
});

export const filterBarLabels = () => ({
  moreFilters: t('admin.common.more_filters'),
  clearAll: t('admin.common.clear_all'),
  closeMoreFilters: t('admin.common.close'),
});

export const dateRangeLabels = (): DateRangeFilterProps['labels'] => ({
  presets: {
    '24h': t('admin.date_range.last_24_hours'),
    today: t('admin.date_range.today'),
    '7d': t('admin.date_range.last_7_days'),
    '30d': t('admin.date_range.last_30_days'),
    '90d': t('admin.date_range.last_90_days'),
    this_month: t('admin.date_range.this_month'),
    custom: t('admin.date_range.custom'),
  },
  from: t('admin.date_range.from'),
  to: t('admin.date_range.to'),
  utc: t('admin.date_range.utc'),
});

export const chartLabels = (category: string): ChartProps['labels'] => ({
  viewAs: t('admin.chart.view_as'),
  chart: t('admin.chart.chart'),
  table: t('admin.chart.show_as_table'),
  category,
  empty: t('admin.chart.no_data'),
});

export const diffLabels = (): JsonDiffProps['labels'] => ({
  field: t('admin.diff.field'),
  before: t('admin.diff.before'),
  after: t('admin.diff.after'),
  added: t('admin.diff.added'),
  removed: t('admin.diff.removed'),
  changed: t('admin.diff.changed'),
  unchanged: t('admin.diff.unchanged'),
  empty: t('admin.diff.not_set'),
});

export const mediaViewerLabels = (region: string): MediaViewerProps['labels'] => ({
  region,
  previous: t('admin.media.previous'),
  next: t('admin.media.next'),
  position: (current, total) => t('admin.media.position', { current, total }),
  loadFailedTitle: t('admin.media.load_failed_title'),
  loadFailedBody: t('admin.media.load_failed_body'),
  reload: t('admin.media.reload'),
});

export const voiceNoteLabels = (region: string): VoiceNoteProps['labels'] => ({
  region,
  play: t('admin.media.play'),
  pause: t('admin.media.pause'),
  position: t('admin.media.scrubber'),
  transcript: t('admin.media.transcript'),
  keyboardHint: t('admin.media.keyboard_hint'),
  loadFailedTitle: t('admin.media.voice_failed_title'),
  loadFailedBody: t('admin.media.load_failed_body'),
});

export const maskedValueLabels = (field: string) => ({
  reveal: t('admin.masked.reveal'),
  revealInContext: t('admin.masked.reveal_in_context', { field }),
  revealedNote: t('admin.masked.revealed_note'),
  noPermission: t('admin.masked.no_permission'),
});

export const stepUpLabels = (): StepUpDialogProps['labels'] => ({
  usePasskey: t('admin.step_up.use_passkey'),
  or: t('admin.step_up.or'),
  codeLabel: t('admin.step_up.code_label'),
  codeHint: t('admin.step_up.code_hint'),
  confirmCode: t('admin.step_up.confirm_code'),
  cancel: t('admin.common.cancel'),
});

/** "5 h 12 min" or "25 min". */
export const formatDuration = (totalMinutes: number) => {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0
    ? t('admin.common.duration_hours', { hours, minutes })
    : t('admin.common.duration_minutes', { minutes });
};

const SLA_KEY = {
  'on-track': 'admin.common.sla_on_track',
  'due-soon': 'admin.common.sla_due_soon',
  overdue: 'admin.common.sla_overdue',
} as const;

export const formatSla = (state: SlaState, minutes: number) =>
  t(SLA_KEY[state], { time: formatDuration(minutes) });

/** Turns a failed rule into the sentence shown under a field. */
export const validationMessage = (error: { type?: string | number }, label: string) =>
  t(
    error.type === 'too_small' || error.type === 'required'
      ? 'admin.validation.empty'
      : error.type === 'too_big'
        ? 'admin.validation.too_long'
        : 'admin.validation.invalid',
    { label },
  );
