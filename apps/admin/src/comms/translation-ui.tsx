import { StatusBadge, type StatusForm, type StatusTone } from '@1minitman/ui-web';
import type { AppLocale } from '@1minitman/contracts';
import { t, type MessageKey } from '../lib/i18n';
import { STATE_LABEL, type CellState } from '../lib/translations';

// Pieces shared by A25d (the list) and A25e (one key): the status badge and the locale names.

const BADGE: Record<CellState, { tone?: StatusTone; form?: StatusForm }> = {
  draft: { form: 'dashed' },
  machine: { tone: 'warning' },
  reviewed: { tone: 'info' },
  published: { tone: 'success' },
  missing: { tone: 'error' },
};

export const StateBadge = ({ state }: { state: CellState }) => (
  <StatusBadge {...BADGE[state]}>{t(STATE_LABEL[state])}</StatusBadge>
);

export const LOCALE_HEADER: Record<AppLocale, MessageKey> = {
  en: 'admin.translations.column_en',
  pcm: 'admin.translations.column_pcm',
  fr: 'admin.translations.column_fr',
};
