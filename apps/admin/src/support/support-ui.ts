import { t, type MessageKey } from '../lib/i18n';

// Shared by the A27 pages (P-0741): their breadcrumb root and the words for each enum value.

export const supportCrumbs = (...rest: { label: string; to?: string }[]) => [
  { label: t('admin.nav.group_support') },
  ...rest,
];

export const statusLabel = (status: string) => t(`admin.support.status_${status}` as MessageKey);

export const channelLabel = (channel: string) =>
  t(`admin.support.channel_${channel}` as MessageKey);
