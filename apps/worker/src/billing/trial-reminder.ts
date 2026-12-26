import { enqueueNotification, withWorkerTx, type Database } from '@1minitman/db';
import { formatMediumDate, formatUsd } from '@1minitman/i18n';
import { planName, storeName } from './member-copy';

// `billing.trial_reminder` (MOD-10-WRK-01, P-0521; plan §4.2, §4.3 rule 12; TRX-309). Hourly: N16
// "Your free trial ends tomorrow" once, in the 24 hours before a store trial's first charge
// (`subscriptions.status = 'trialing'`, `trial_end`, written by `billing.sync`). The app's own
// trials (the `trials` table, MOD-10-API-06, P-0513) are not built yet and are left to it
// (GAP-MOD10-67), as is the question whether the stores' own reminders make N16 a second one.
// The dedupe key holds the subscription and its trial end, so a run twice sends once and a new
// trial gets its own reminder. An erased member is sent nothing.

/** Trials considered per run. */
export const TRIAL_REMINDER_BATCH = 200;
/** N16 goes out this long before the charge [UF §10.2]. */
export const TRIAL_REMINDER_HOURS = 24;

export const runTrialReminders = async (
  database: Database,
  {
    signal,
    onlyUsers,
    now: clock = () => new Date(),
  }: {
    signal?: AbortSignal;
    /** Tests only: consider these members' trials and no others. */
    onlyUsers?: readonly string[];
    now?: () => Date;
  } = {},
): Promise<{ reminded: number }> => {
  const now = clock();
  const until = new Date(now.getTime() + TRIAL_REMINDER_HOURS * 3_600_000);
  const scoped = onlyUsers
    ? database.sql`AND s.user_id = ANY(${[...onlyUsers]}::uuid[])`
    : database.sql``;
  const due = await database.sql<
    {
      id: string;
      user_id: string;
      plan: string;
      provider: string;
      trial_end: string;
      cents: number;
      locale: string;
      tz: string;
    }[]
  >`
    SELECT s.id::text AS id, s.user_id::text AS user_id, s.plan_code::text AS plan,
           s.provider::text AS provider, s.trial_end::text AS trial_end,
           p.amount_usd_cents::int AS cents,
           u.locale::text AS locale, coalesce(pr.timezone, 'Africa/Lagos') AS tz
      FROM subscriptions s
      JOIN users u ON u.id = s.user_id
      JOIN prices p ON p.id = s.price_id
      LEFT JOIN profiles pr ON pr.user_id = s.user_id
     WHERE s.status = 'trialing' AND s.provider IN ('app_store', 'google_play')
       AND s.trial_end > ${now.toISOString()}::timestamptz AND s.trial_end <= ${until.toISOString()}::timestamptz
       AND u.deleted_at IS NULL AND u.status <> 'deleted' ${scoped}
     ORDER BY s.trial_end, s.id LIMIT ${TRIAL_REMINDER_BATCH}`;
  let reminded = 0;
  for (const row of due) {
    if (signal?.aborted) break;
    // P-1083 (1MM-STD-17 §6): the plan and store in the member's locale, the day as a medium date
    // in their locale and zone, and the price in the brand format (US dollars in every locale until
    // GAP-STD17-02; GAP-MOD10-70: the store's local price).
    const result = await withWorkerTx(database, (tx) =>
      enqueueNotification(tx, {
        templateCode: 'N16',
        recipient: { kind: 'member', userId: row.user_id },
        params: {
          plan: planName(row.plan, row.locale),
          amount: formatUsd(row.cents),
          date: formatMediumDate(new Date(row.trial_end), row.locale, row.tz),
          store: storeName(row.provider, row.locale),
        },
        dedupeKey: `n16:${row.id}:${new Date(row.trial_end).toISOString()}`,
      }),
    );
    if (result.ids.length > 0) reminded += 1;
  }
  return { reminded };
};
