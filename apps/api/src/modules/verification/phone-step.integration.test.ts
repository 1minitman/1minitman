import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import { TEST_COUNTRY_CODES, withSharedTablesLock } from '@1minitman/db/test-support';
import { sql } from 'drizzle-orm';
import { destinationHash } from '../member-identity';
import { createPhoneStep } from './application/phone-step';
import { ensureDraft, markStepDone, readApplicationView } from './infrastructure/application-store';
import { postgresPhoneStepStore } from './infrastructure/phone-step-store';
import type { PhoneStepStore } from './application/phone-step-ports';

// MOD-06-API-03 (P-0413) on PostgreSQL: the phone step's rows. One account per verified number
// (rule 5, `uq_phone_one_account`), the member's earlier number released, the country from the
// longest dial code, and the verification record linked to the application.

const memberUrl = process.env.DATABASE_URL;
const adminUrl = process.env.ADMIN_DATABASE_URL;
const run = crypto.randomUUID().slice(0, 8);
// Numbers unique to this run: +234 80 and eight digits from the run id.
const digits = [...run].map((c) => (parseInt(c, 16) % 10).toString()).join('');
const number = (n: number) => `+23480${digits.slice(0, 6)}${n.toString().padStart(2, '0')}`;

describe.skipIf(!memberUrl || !adminUrl)(
  'the badge phone step on PostgreSQL (MOD-06-API-03)',
  () => {
    let database: Database;
    let admin: Database;
    let store: PhoneStepStore;
    const members: string[] = [];

    beforeAll(() => {
      database = createDatabase({ url: memberUrl!, surface: 'member', appEnv: 'local' });
      admin = createDatabase({ url: adminUrl!, surface: 'admin', appEnv: 'local' });
      store = postgresPhoneStepStore(database);
    });
    afterAll(async () => {
      if (members.length > 0) {
        await withSharedTablesLock(
          () => admin.db.execute(sql`DELETE FROM users WHERE id IN ${members}`),
          adminUrl!,
        );
      }
      await database.close();
      await admin.close();
    });

    let n = 0;
    const newMember = async () => {
      n += 1;
      const [row] = await admin.db.execute<{ id: string }>(sql`
      INSERT INTO users (email, first_name, last_name, status, onboarding_step, locale)
      VALUES (${`phone.${run}.${n}@example.test`}, 'Synthetic', 'Member', 'active', 10, 'fr')
      RETURNING id::text AS id`);
      members.push(row!.id);
      return row!.id;
    };
    const save = (memberId: string, e164: string) =>
      store.inTransaction(memberId, async (tx) =>
        tx.saveVerified({ e164, country: 'NG', channel: 'sms', type: 'mobile', carrier: 'MTN' }),
      );
    const current = async (memberId: string) => [
      ...(await admin.db.execute<Record<string, unknown>>(sql`
      SELECT e164::text AS e164, verified_channel::text AS channel, number_type::text AS type,
             released_at IS NULL AS current, verified_at IS NOT NULL AS verified
        FROM phone_numbers WHERE user_id = ${memberId}::uuid ORDER BY created_at`)),
    ];

    test('the country is read from the dial code; the locale from the member', async () => {
      const id = await newMember();
      await store.inTransaction(id, async (tx) => {
        expect(await tx.countryOf('+2348031234567')).toBe('NG');
        // +999 dials no country (ITU reserved); only a test country another suite added (QM–QZ,
        // TEST_COUNTRY_CODES, all on +999) may answer it, never a real one (suite order, P-0952).
        expect([null, ...TEST_COUNTRY_CODES]).toContain(await tx.countryOf('+999123'));
        expect(await tx.locale()).toBe('fr');
      });
    });

    test('a verified number becomes the current one; a new number releases the earlier', async () => {
      const id = await newMember();
      const first = await save(id, number(1));
      expect(first).toMatchObject({ dialCode: '+234' });
      expect(Date.parse(first!.verifiedAt)).not.toBeNaN();
      await save(id, number(2));
      expect(await current(id)).toEqual([
        { e164: number(1), channel: 'sms', type: 'mobile', current: false, verified: true },
        { e164: number(2), channel: 'sms', type: 'mobile', current: true, verified: true },
      ]);
      // Verifying the same number again keeps one current row.
      await save(id, number(2));
      expect((await current(id)).filter((row) => row.current)).toHaveLength(1);
    });

    test('rule 5: a number another account verified is held, and saving it answers null', async () => {
      const owner = await newMember();
      const other = await newMember();
      await save(owner, number(3));
      await store.inTransaction(other, async (tx) => {
        expect(await tx.numberHeldByAnother(number(3))).toBe(true);
        expect(await tx.numberHeldByAnother(number(4))).toBe(false);
      });
      await store.inTransaction(owner, async (tx) => {
        expect(await tx.numberHeldByAnother(number(3))).toBe(false);
      });
      expect(await save(other, number(3))).toBeNull();
      // The member's transaction survives the refusal (a savepoint): the other's rows are unchanged.
      expect(await current(other)).toEqual([]);
    });

    test('the whole step with MOD-06-API-02: start opens the draft, confirm marks phone done', async () => {
      const id = await newMember();
      const e164 = number(9);
      const challengeId = crypto.randomUUID();
      const pending = new Map<string, unknown>();
      const step = createPhoneStep({
        limit: () => Promise.resolve({ outcome: 'allowed' as const }),
        allowedCountries: () => Promise.resolve(['NG']),
        otp: {
          issue: () =>
            Promise.resolve({
              challengeId,
              code: '123456',
              hint: '+234***09',
              expiresAt: new Date(Date.now() + 600_000),
              resendAt: new Date(Date.now() + 60_000),
            }),
          verifyChallenge: () =>
            Promise.resolve({
              id: challengeId,
              userId: id,
              destinationHash: destinationHash('sms', e164),
            } as never),
        },
        store,
        lookup: { lookup: () => Promise.resolve({ type: 'mobile', carrier: null }) },
        pending: {
          put: (key, value) => (pending.set(key, value), Promise.resolve()),
          get: (key) => Promise.resolve((pending.get(key) as never) ?? null),
          drop: (key) => (pending.delete(key), Promise.resolve()),
        },
        tracking: { ensureDraft, markStepDone, readApplicationView },
        sender: { send: () => Promise.resolve() },
      });
      await step.start(id, { e164, channel: 'sms', badgeContext: { trigger_surface: 'like' } });
      const [draft] = await admin.db.execute<{ status: string; trigger_surface: string }>(sql`
      SELECT status::text AS status, trigger_surface FROM badge_applications WHERE user_id = ${id}::uuid`);
      expect(draft).toEqual({ status: 'draft', trigger_surface: 'like' });
      const done = await step.confirm(id, { challengeId, code: '123456' });
      expect(done.application?.steps_done).toContain('phone');
      expect(done.application?.current_step).not.toBe('phone');
      const [record] = await admin.db.execute<{ linked: boolean }>(sql`
      SELECT badge_application_id IS NOT NULL AS linked FROM verification_records
       WHERE user_id = ${id}::uuid AND kind = 'phone'`);
      expect(record!.linked).toBe(true);
    });

    test('the check is recorded as a phone verification, linked to the application when one is open', async () => {
      const id = await newMember();
      await store.inTransaction(id, (tx) => tx.recordVerification(null));
      const rows = await admin.db.execute<Record<string, unknown>>(sql`
      SELECT kind::text AS kind, vendor, result::text AS result, badge_application_id
        FROM verification_records WHERE user_id = ${id}::uuid`);
      expect([...rows]).toEqual([
        { kind: 'phone', vendor: 'otp', result: 'pass', badge_application_id: null },
      ]);
    });
  },
);
