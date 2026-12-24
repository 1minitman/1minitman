import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { recordingLogger } from '../platform/test-support';
import { HOLD_REVIEW_NOTICE, holdsReview, runHoldsReview } from './holds-review';

// holds.review on PostgreSQL as app_worker (MOD-16-WRK-03, P-0705; TRX-483; coordinator ruling of
// 21 Dec 2026). Fixtures are written by the owner login and removed afterwards; every assertion
// reads only this file's holds and admins.

const lit = (ids: readonly string[]) => `{${ids.join(',')}}`;
const LETTERS = 'abcdefghijklmnopqrstuvwxyz';
const word = () =>
  Array.from({ length: 8 }, () => LETTERS[Math.floor(Math.random() * LETTERS.length)]).join('');

describe.skipIf(!databaseTestsReady || !migrationUrl)('holds.review', () => {
  let worker: Database;
  const owner = postgres(migrationUrl ?? '', { max: 1, onnotice: () => {} });
  const admins: string[] = [];
  const roles: string[] = [];
  const holds: string[] = [];

  const admin = async (status = 'active') => {
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
      VALUES (${`holds.${word()}@example.com`}, 'Synthetic Admin', 'holds', ${status}::admin_status_t,
              'not-a-real-hash')
      RETURNING id::text AS id`;
    admins.push(row!.id);
    return row!.id;
  };
  /** An admin holding `privacy.legal_holds`; `grant` makes the role grant revoked or expired. */
  const officer = async (status = 'active', grant: 'live' | 'revoked' | 'expired' = 'live') => {
    const id = await admin(status);
    const [role] = await owner<{ id: string }[]>`
      INSERT INTO admin_roles (key, name, description)
      VALUES (${`t_holds_${word()}`}, 'Test holds', 'holds review test role') RETURNING id::text AS id`;
    roles.push(role!.id);
    await owner`INSERT INTO admin_role_permissions (role_id, permission_key)
                VALUES (${role!.id}::uuid, 'privacy.legal_holds')`;
    await owner`INSERT INTO admin_user_roles (admin_id, role_id, scope_kind, granted_at, expires_at,
                                              revoked_at, revoked_by)
                VALUES (${id}::uuid, ${role!.id}::uuid, 'global', now() - interval '10 days',
                        ${grant === 'expired' ? owner`now() - interval '1 day'` : null},
                        ${grant === 'revoked' ? owner`now() - interval '1 day'` : null},
                        ${grant === 'revoked' ? id : null}::uuid)`;
    return id;
  };
  /** A hold placed 40 days ago, reviewed `reviewDays` from now (negative: past), in `status`. */
  const hold = async (requestedBy: string, status: string, reviewDays: number) => {
    const released = status === 'released';
    const [row] = await owner<{ id: string }[]>`
      INSERT INTO legal_holds (scope_kind, scope_id, reason, requested_by, placed_at, review_at, status,
                               released_at, released_by)
      VALUES ('report', ${crypto.randomUUID()}::uuid, 'Synthetic hold for review', ${requestedBy}::uuid,
              now() - interval '40 days', now() + make_interval(days => ${reviewDays}::int), ${status},
              ${released ? new Date().toISOString() : null}::timestamptz,
              ${released ? requestedBy : null}::uuid)
      RETURNING id::text AS id`;
    holds.push(row!.id);
    return row!.id;
  };
  const noticesFor = async (holdId: string) =>
    (
      await owner<{ admin_id: string }[]>`
        SELECT admin_id::text AS admin_id FROM admin_notifications
         WHERE type = ${HOLD_REVIEW_NOTICE} AND link = ${`/privacy/legal-holds/${holdId}`}
         ORDER BY admin_id`
    ).map((r) => r.admin_id);

  beforeAll(() => {
    worker = createDatabase({ url: workerUrl ?? '', surface: 'worker', appEnv: 'local', max: 2 });
  });

  afterAll(async () => {
    if (admins.length > 0) {
      await owner`DELETE FROM admin_notifications WHERE admin_id = ANY (${lit(admins)}::uuid[])`;
    }
    if (holds.length > 0)
      await owner`DELETE FROM legal_holds WHERE id = ANY (${lit(holds)}::uuid[])`;
    if (admins.length > 0) {
      await owner`DELETE FROM admin_user_roles WHERE admin_id = ANY (${lit(admins)}::uuid[])`;
    }
    if (roles.length > 0) {
      await owner`DELETE FROM admin_role_permissions WHERE role_id = ANY (${lit(roles)}::uuid[])`;
      await owner`DELETE FROM admin_roles WHERE id = ANY (${lit(roles)}::uuid[])`;
    }
    if (admins.length > 0)
      await owner`DELETE FROM admin_users WHERE id = ANY (${lit(admins)}::uuid[])`;
    await owner.end();
    await worker.close();
  });

  test('a protecting hold past its review date notifies its requester and every active officer, once per date', async () => {
    const requester = await admin();
    const officerA = await officer();
    const suspended = await officer('suspended');
    const live = await hold(requester, 'live', -1);
    const pending = await hold(requester, 'pending_approval', -2);
    const released = await hold(requester, 'released', -1);
    const notYet = await hold(requester, 'live', 5);

    expect(await runHoldsReview(worker)).toBeGreaterThanOrEqual(4);
    for (const id of [live, pending]) {
      const told = await noticesFor(id);
      expect(told).toContain(requester);
      expect(told).toContain(officerA);
      expect(told).not.toContain(suspended);
    }
    expect(await noticesFor(released)).toEqual([]);
    expect(await noticesFor(notYet)).toEqual([]);
    const [notice] = await owner<{ title: string; dedupe_key: string }[]>`
      SELECT title, dedupe_key FROM admin_notifications
       WHERE admin_id = ${requester}::uuid AND link = ${`/privacy/legal-holds/${live}`}`;
    expect(notice!.title).toMatch(/^Legal hold LH-\d+ is due for review$/);

    // A second run writes nothing more for these holds.
    const before = (await noticesFor(live)).length + (await noticesFor(pending)).length;
    await runHoldsReview(worker);
    expect((await noticesFor(live)).length + (await noticesFor(pending)).length).toBe(before);
  });

  // Review of #712 (folded into its merge-up, coordinator, 21 Dec 2026).
  test('an officer whose grant is revoked or expired is not told', async () => {
    const requester = await admin();
    const current = await officer();
    const revoked = await officer('active', 'revoked');
    const expired = await officer('active', 'expired');
    const due = await hold(requester, 'live', -1);
    await runHoldsReview(worker);
    const told = await noticesFor(due);
    expect(told).toContain(current);
    expect(told).not.toContain(revoked);
    expect(told).not.toContain(expired);
  });

  test('a new review date notifies again, once (the dedupe key carries the date)', async () => {
    const requester = await admin();
    const due = await hold(requester, 'live', -3);
    await runHoldsReview(worker);
    const first = (await noticesFor(due)).filter((who) => who === requester).length;
    expect(first).toBe(1);
    // The date moves (by SQL: changing it through A36 is GAP-MOD16-52); still past, so due again.
    await owner`UPDATE legal_holds SET review_at = review_at + interval '1 day' WHERE id = ${due}::uuid`;
    await runHoldsReview(worker);
    await runHoldsReview(worker);
    expect((await noticesFor(due)).filter((who) => who === requester).length).toBe(2);
  });

  test('the job logs counts only', async () => {
    const logger = recordingLogger();
    await holdsReview.handle({}, { database: worker, logger });
    expect(JSON.stringify(logger.lines)).not.toMatch(/LH-\d+|legal-holds\//);
  });
});
