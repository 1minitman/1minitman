import { sql } from 'drizzle-orm';
import { assertRange, type DayRange } from './analytics-cells';
import type { Tx } from './transactions';

// MOD-18 metric `otp_delivery_success` (P-0979, TRX-754; GAP-MOD18-12; [UF §13.2] "OTP delivery
// success (Nigeria)"): phone codes sent to a country's numbers over a range of UTC days, and how many
// the provider reported delivered or failed. Counted per challenge (a resend is the same code's
// challenge). For the admin API (`app_admin_api` reads these columns). Until the phone sender is
// wired and applies its receipts (GAP-MOD03-36), nothing is sent and every count is zero.

export interface OtpDelivery {
  sent: number;
  delivered: number;
  failed: number;
  /** delivered ÷ sent, four decimals; null when nothing was sent. */
  rate: number | null;
}

export const otpDelivery = async (
  tx: Tx,
  range: DayRange,
  country: string,
): Promise<OtpDelivery> => {
  assertRange(range);
  const [row] = (await tx.execute(sql`
    SELECT count(*) AS sent,
           count(*) FILTER (WHERE delivered_at IS NOT NULL) AS delivered,
           count(*) FILTER (WHERE delivery_failed_at IS NOT NULL AND delivered_at IS NULL) AS failed
      FROM otp_challenges
     WHERE channel <> 'email'
       AND country = ${country}
       AND created_at >= ${range.from}::date::timestamp AT TIME ZONE 'UTC'
       AND created_at < (${range.to}::date + 1)::timestamp AT TIME ZONE 'UTC'`)) as unknown as {
    sent: unknown;
    delivered: unknown;
    failed: unknown;
  }[];
  const sent = Number(row?.sent ?? 0);
  const delivered = Number(row?.delivered ?? 0);
  return {
    sent,
    delivered,
    failed: Number(row?.failed ?? 0),
    rate: sent === 0 ? null : Math.round((delivered / sent) * 10_000) / 10_000,
  };
};
