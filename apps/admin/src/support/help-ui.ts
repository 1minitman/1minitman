import type { StatusTone } from '@1minitman/ui-web';
import type { ContentStatus, HelpAction, HelpAudience, HelpLocale } from '../lib/help';
import { t, type MessageKey } from '../lib/i18n';

// The words for the help centre's enums (P-0743).

export const contentStatusLabel = (status: ContentStatus) =>
  t(`admin.help.status_${status}` as MessageKey);

export const contentStatusTone = (status: ContentStatus): StatusTone =>
  status === 'published'
    ? 'success'
    : status === 'in_review' || status === 'approved' || status === 'scheduled'
      ? 'info'
      : 'neutral';

export const localeLabel = (locale: HelpLocale) => t(`admin.help.locale_${locale}` as MessageKey);

export const actionLabel = (action: HelpAction) =>
  t(`admin.help.action_${action.replace('-', '_')}` as MessageKey);

/** P-1201 (TRX-975): who reads the article. */
export const audienceLabel = (audience: HelpAudience) =>
  t(`admin.help.audience_${audience}` as MessageKey);
