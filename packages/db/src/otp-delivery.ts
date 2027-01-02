import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// The writer of GAP-MOD18-12 (P-1490, TRX-1265; migration 0278): a one-time code's delivery
// outcome, for the MOD-18 launch measure "OTP delivery success" (`otpDelivery()`).
//
// - `recordOtpSend()`: the sender's answer. An accepted send stores the provider and its message id
//   on the challenge, so a later receipt can find it; a send the provider refused outright (no
//   receipt will ever come) is a failed delivery at once. A resend replaces the message id: the
//   challenge's outcome is its latest message's.
// - `applyOtpReceipt()`: a provider's receipt (the worker, from `/webhooks/twilio-status`). The
//   first time of each outcome is kept. `delivered_at` wins in the measure: a code reported failed
//   and later delivered counts as delivered.
//
// Receipts come within hours of the send, so the lookup reads only challenges created in the
// window before the receipt (`idx_otp_brin` on `created_at`); there is no index on the message id.

/** How far back a receipt's challenge can have been created. */
export const OTP_RECEIPT_WINDOW_HOURS = 48;

export type OtpSendResult = { providerMessageId: string } | { refused: true };

export const recordOtpSend = async (
  tx: Tx,
  input: { challengeId: string; provider: string; result: OtpSendResult; at?: Date },
): Promise<void> => {
  const at = (input.at ?? new Date()).toISOString();
  if ('providerMessageId' in input.result) {
    await tx.execute(sql`
      UPDATE otp_challenges
         SET provider = ${input.provider}, provider_msg_id = ${input.result.providerMessageId}
       WHERE id = ${input.challengeId}::uuid`);
    return;
  }
  await tx.execute(sql`
    UPDATE otp_challenges
       SET provider = ${input.provider},
           delivery_failed_at = COALESCE(delivery_failed_at, ${at}::timestamptz)
     WHERE id = ${input.challengeId}::uuid`);
};

/** Applies one receipt; true when a challenge carries that message. */
export const applyOtpReceipt = async (
  tx: Tx,
  input: {
    provider: string;
    providerMessageId: string;
    outcome: 'delivered' | 'failed';
    at: Date;
  },
): Promise<boolean> => {
  const at = input.at.toISOString();
  const since = sql`${at}::timestamptz - make_interval(hours => ${OTP_RECEIPT_WINDOW_HOURS})`;
  const rows = (input.outcome === 'delivered'
    ? await tx.execute(sql`
          UPDATE otp_challenges
             SET delivered_at = COALESCE(delivered_at, ${at}::timestamptz)
           WHERE provider = ${input.provider} AND provider_msg_id = ${input.providerMessageId}
             AND created_at >= ${since}
          RETURNING id`)
    : await tx.execute(sql`
          UPDATE otp_challenges
             SET delivery_failed_at = COALESCE(delivery_failed_at, ${at}::timestamptz)
           WHERE provider = ${input.provider} AND provider_msg_id = ${input.providerMessageId}
             AND created_at >= ${since}
          RETURNING id`)) as unknown as { id: string }[];
  return rows.length > 0;
};
