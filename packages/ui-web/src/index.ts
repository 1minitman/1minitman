// The public surface of the web component library. Apps import from '@1minitman/ui-web'
// only: never a file inside the package.
export { ApprovalNotice, type ApprovalNoticeProps } from './components/approval-notice';
export { Button, type ButtonProps } from './components/button';
export { Chart, type ChartKind, type ChartProps, type ChartSeries } from './components/chart';
export { CodeBlock, type CodeBlockProps } from './components/code-block';
export { ConfirmDialog, type ConfirmDialogProps } from './components/confirm-dialog';
export { CopyButton, type CopyButtonProps } from './components/copy-button';
export {
  DataTable,
  type DataTableColumn,
  type DataTableProps,
  type DataTableSort,
} from './components/data-table';
export {
  DATE_PRESETS,
  DateRangeFilter,
  resolveDateRange,
  type AnyDateRange,
  type DatePreset,
  type DateRangeFilterProps,
  type DateRangeValue,
} from './components/date-range-filter';
export { DetailDrawer, type DetailDrawerProps } from './components/detail-drawer';
export { Dialog, type DialogProps } from './components/dialog';
export { EmptyState, type EmptyStateProps } from './components/empty-state';
export { ErrorState, type ErrorStateProps } from './components/error-state';
export {
  Field,
  countCharacters,
  type FieldControlProps,
  type FieldProps,
} from './components/field';
export {
  FilterBar,
  SEARCH_DEBOUNCE_MS,
  SEARCH_MIN_CHARACTERS,
  type FilterBarProps,
  type FilterChip,
} from './components/filter-bar';
export {
  Form,
  FormField,
  fieldId,
  useZodForm,
  type FormFieldProps,
  type FormFieldRenderProps,
  type FormProps,
} from './components/form';
export {
  Checkbox,
  Select,
  TextArea,
  TextInput,
  type CheckboxProps,
  type SelectProps,
  type TextAreaProps,
  type TextInputProps,
} from './components/input';
export {
  JsonDiff,
  diffChange,
  diffRecords,
  type JsonDiffChange,
  type JsonDiffProps,
  type JsonDiffRow,
} from './components/json-diff';
export {
  KeyValueList,
  type KeyValueItem,
  type KeyValueListProps,
} from './components/key-value-list';
export { MaskedValue, type MaskedValueProps } from './components/masked-value';
export {
  MediaViewer,
  VoiceNote,
  type MediaPhoto,
  type MediaViewerProps,
  type VoiceNoteProps,
} from './components/media-viewer';
export { Notice, type NoticeProps, type NoticeTone } from './components/notice';
export {
  SegmentedControl,
  type SegmentedControlProps,
  type SegmentedOption,
} from './components/segmented-control';
export { Sheet, type SheetProps } from './components/sheet';
export {
  LoadingRegion,
  SKELETON_DELAY_MS,
  Skeleton,
  useDelayed,
  type LoadingRegionProps,
  type SkeletonProps,
} from './components/skeleton';
export {
  SLA_DUE_SOON_MS,
  SlaTimer,
  slaStatus,
  type SlaState,
  type SlaTimerProps,
} from './components/sla-timer';
export { Spinner, type SpinnerProps } from './components/spinner';
export { StatTile, type StatTileProps } from './components/stat-tile';
export {
  StatusBadge,
  type StatusBadgeProps,
  type StatusForm,
  type StatusTone,
} from './components/status-badge';
export { StepUpDialog, type StepUpDialogProps } from './components/step-up-dialog';
export { TierBadge, type Tier, type TierBadgeProps } from './components/tier-badge';
export { Timeline, type TimelineEvent, type TimelineProps } from './components/timeline';
export {
  TOAST_SUCCESS_MS,
  TOAST_UNDO_MS,
  ToastProvider,
  useToast,
  type ToastOptions,
  type ToastProviderProps,
} from './components/toast';
export { cn } from './lib/cn';
export {
  ERROR_SUMMARY_ATTRIBUTE,
  focusFirstInvalid,
  useGroupError,
  useInvalidSubmit,
} from './lib/invalid-submit';
export { initDensity, useDensity, type DensitySetting } from './theme/density';
export { initTheme, useTheme, type ThemeSetting } from './theme/theme';
