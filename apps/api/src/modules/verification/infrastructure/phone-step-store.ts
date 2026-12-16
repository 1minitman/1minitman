import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { countryOfNumber } from '../domain/phone-step';
import type { PhoneStepStore, PhoneStepTx } from '../application/phone-step-ports';

// PostgreSQL side of the badge phone step (MOD-06-API-03). `phone_numbers` and
// `verification_records` have no row-level policy, so every query names the member's id.

const isUniqueViolation = (error: unknown) =>
  typeof error === 'object' &&
  error !== null &&
  ((error as { code?: string }).code === '23505' ||
    (error as { cause?: { code?: string } }).cause?.code === '23505');

const countries = async (tx: Tx) =>
  (
    await tx.execute<{ iso2: string; dial_code: string }>(
      sql`SELECT iso2::text AS iso2, dial_code FROM countries`,
    )
  ).map((row) => ({ iso2: row.iso2, dialCode: row.dial_code }));

export const phoneStepTx = (tx: Tx, memberId: string): PhoneStepTx => ({
  tx,
  async locale() {
    const [row] = await tx.execute<{ locale: 'en' | 'pcm' | 'fr' }>(
      sql`SELECT locale::text AS locale FROM users WHERE id = ${memberId}::uuid`,
    );
    return row?.locale ?? 'en';
  },
  async numberHeldByAnother(e164) {
    const [row] = await tx.execute<{ held: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM phone_numbers
                      WHERE e164 = ${e164} AND verified_at IS NOT NULL AND released_at IS NULL
                        AND user_id <> ${memberId}::uuid) AS held`);
    return row?.held === true;
  },
  async countryOf(e164) {
    return countryOfNumber(e164, await countries(tx));
  },
  async saveVerified({ e164, country, channel, type, carrier }) {
    // A savepoint, so a number another account verified in between refuses without ending the
    // member's transaction.
    try {
      return await tx.transaction(async (inner) => {
        await inner.execute(sql`
          UPDATE phone_numbers SET released_at = now()
           WHERE user_id = ${memberId}::uuid AND released_at IS NULL AND e164 <> ${e164}`);
        const [row] = await inner.execute<{ verified_at: string }>(sql`
          INSERT INTO phone_numbers (user_id, e164, country, number_type, carrier_name, verified_at,
                                     verified_channel)
          VALUES (${memberId}::uuid, ${e164}, ${country}::iso_country, ${type}::phone_type_t, ${carrier},
                  now(), ${channel}::otp_channel_t)
          ON CONFLICT (user_id) WHERE released_at IS NULL DO UPDATE
             SET verified_at = now(), verified_channel = EXCLUDED.verified_channel,
                 number_type = EXCLUDED.number_type, carrier_name = EXCLUDED.carrier_name,
                 country = EXCLUDED.country
          RETURNING verified_at::text AS verified_at`);
        const [dial] = await inner.execute<{ dial_code: string }>(
          sql`SELECT dial_code FROM countries WHERE iso2 = ${country}`,
        );
        return {
          verifiedAt: new Date(row!.verified_at).toISOString(),
          dialCode: dial?.dial_code ?? '',
        };
      });
    } catch (error) {
      if (isUniqueViolation(error)) return null;
      throw error;
    }
  },
  async recordVerification(applicationId) {
    // Migration 0088 (TRX-263): the member API records a verification only through this definer.
    await tx.execute(sql`
      SELECT record_verification(${memberId}::uuid, 'phone', 'otp', NULL, NULL, 'pass', NULL,
                                 ${applicationId}::uuid)`);
  },
});

export const postgresPhoneStepStore = (database: Database): PhoneStepStore => ({
  inTransaction: (memberId, run) =>
    withMemberTx(database, memberId, (tx) => run(phoneStepTx(tx, memberId))),
});
