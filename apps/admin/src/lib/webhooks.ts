import type { AdminWebhookHealthSchema, WEBHOOK_PROVIDERS } from '@1minitman/contracts';
import type { z } from 'zod';
import { formatDayTime } from '../auth/format';
import { t, type MessageKey } from './i18n';
import { durationText } from './rate-limits';

// The A31i webhook health (MOD-02-ADM-02b): pure helpers over the API's 24-hour read model,
// read-only. Counts of waiting messages and of bad signatures are not in the API, so the page
// shows the oldest waiting age and the last bad signature's time (GAP-MOD02-86, -87).

export type WebhookHealth = z.infer<typeof AdminWebhookHealthSchema>;
export type ProviderRow = WebhookHealth['providers'][number];
export type Provider = (typeof WEBHOOK_PROVIDERS)[number];

/** The console's name and line for each provider (GAP-MOD02-85). */
export const providerName = (provider: Provider) =>
  t(`admin.webhooks.name_${provider}` as MessageKey);
export const providerWhat = (provider: Provider) =>
  t(`admin.webhooks.what_${provider}` as MessageKey);

/** Busiest first, as on the board; ties by name. */
export const byReceived = (rows: readonly ProviderRow[]) =>
  [...rows].sort((a, b) => b.received - a.received || a.provider.localeCompare(b.provider));

const count = (value: number) => value.toLocaleString('en-US');

/** "14 min": how long a time is in the past, never below one second. */
export const ageText = (iso: string, now = Date.now()) =>
  durationText(Math.max(1, Math.floor((now - Date.parse(iso)) / 1_000)));

/** The oldest message still waiting across providers, or null when all are processed. */
export const oldestWaiting = (rows: readonly ProviderRow[]) =>
  rows
    .map((row) => row.oldest_unprocessed_at)
    .filter((at): at is string => at !== null)
    .sort()[0] ?? null;

/** The latest bad signature across providers, or null. */
export const lastBadSignature = (rows: readonly ProviderRow[]) =>
  rows
    .map((row) => row.last_signature_failure_at)
    .filter((at): at is string => at !== null)
    .sort()
    .at(-1) ?? null;

/** The four tiles of the board (GAP-MOD02-86). */
export const tiles = (rows: readonly ProviderRow[], now = Date.now()) => {
  const failed = rows.filter((row) => row.failed > 0);
  const oldest = oldestWaiting(rows);
  const signature = lastBadSignature(rows);
  return [
    {
      id: 'received',
      label: t('admin.webhooks.tile_received'),
      value: count(rows.reduce((sum, row) => sum + row.received, 0)),
      note: t('admin.webhooks.tile_received_note'),
    },
    {
      id: 'failed',
      label: t('admin.webhooks.tile_failed'),
      value: count(failed.reduce((sum, row) => sum + row.failed, 0)),
      note:
        failed.length === 0
          ? t('admin.webhooks.tile_failed_none')
          : [...failed]
              .sort((a, b) => b.failed - a.failed || a.provider.localeCompare(b.provider))
              .map((row) => `${providerName(row.provider)} ${count(row.failed)}`)
              .join(' · '),
    },
    {
      id: 'waiting',
      label: t('admin.webhooks.tile_waiting'),
      value: oldest === null ? t('admin.webhooks.none') : ageText(oldest, now),
      note: t(oldest === null ? 'admin.webhooks.all_processed' : 'admin.webhooks.oldest_waiting'),
    },
    {
      id: 'signature',
      label: t('admin.webhooks.tile_signature'),
      value: signature === null ? t('admin.webhooks.none') : formatDayTime(signature),
      note: t('admin.webhooks.tile_signature_note'),
    },
  ];
};

/** "14 min" or "None waiting" (GAP-MOD02-87). */
export const waitingText = (row: ProviderRow, now = Date.now()) =>
  row.oldest_unprocessed_at === null
    ? t('admin.webhooks.none_waiting')
    : ageText(row.oldest_unprocessed_at, now);

/** The last bad signature's time, or "None" (GAP-MOD02-87). */
export const signatureText = (row: ProviderRow) =>
  row.last_signature_failure_at === null
    ? t('admin.webhooks.none')
    : formatDayTime(row.last_signature_failure_at);

/** Providers with messages still waiting: the page's banner (GAP-MOD02-88). */
export const backlog = (rows: readonly ProviderRow[]) =>
  rows.filter((row) => row.oldest_unprocessed_at !== null);
