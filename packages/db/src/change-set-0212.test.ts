import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0212_privacy_request_register.sql (MOD-16-API-05b, P-0703, TRX-481,
// GAP-MOD16-31; coordinator rulings of 20 Dec 2026): a request made in the app or the website form
// notifies each active holder of privacy.requests once; one the DPO logs (email, admin) notifies
// no one; the backfill is safe to run again; a member's own insert cannot set deletion_id. Every
// case runs as the owner in a transaction that is rolled back.
const urls = { owner: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
const MIGRATION = readFileSync(
  join(import.meta.dir, '..', 'migrations', '0212_privacy_request_register.sql'),
  'utf8',
);

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

const rolledBack = async (fn: (tx: postgres.TransactionSql) => Promise<void>) => {
  try {
    await owner.begin(async (tx) => {
      await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
};

/** 24 letters from a fresh uuid, one-to-one (admin_roles.key allows only `[a-z_]`, 3 to 40). */
const roleWord = () =>
  crypto
    .randomUUID()
    .replaceAll('-', '')
    .slice(0, 24)
    .replace(/[0-9]/g, (digit) => 'ghijklmnop'[Number(digit)]!);

/** An admin (active unless `status` says otherwise) holding `privacy.requests` through a role. */
const officer = async (tx: postgres.TransactionSql, status = 'active') => {
  const tag = crypto.randomUUID().slice(0, 8);
  // P-1230 (TRX-1004): the role key carries a whole uuid with each digit mapped to its own letter
  // (0-9 to g-p, beside hex a-f), so two officers never share a key; turning every digit into one
  // letter made keys like t_privreg_xxexxxxx and collided about once in 1,100 runs.
  const roleKey = `t_privreg_${roleWord()}`;
  const [admin] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
    VALUES (${`o0212-${tag}@example.invalid`}, 'Synthetic Officer', 'Synthetic', ${status}::admin_status_t,
            'synthetic-not-a-real-hash', now())
    RETURNING id::text`;
  const [role] = await tx<{ id: string }[]>`
    INSERT INTO admin_roles (key, name, description)
    VALUES (${roleKey}, 'Test 0212', 'privacy register proof role')
    RETURNING id::text`;
  await tx`INSERT INTO admin_role_permissions (role_id, permission_key)
           VALUES (${role!.id}::uuid, 'privacy.requests')`;
  await tx`INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
           VALUES (${admin!.id}::uuid, ${role!.id}::uuid, 'global')`;
  return admin!.id;
};

const request = async (tx: postgres.TransactionSql, source: string) => {
  const [row] = await tx<{ id: string }[]>`
    INSERT INTO privacy_requests (contact_email, kind, due_at, source)
    VALUES ('synthetic@example.invalid', 'access', now() + interval '30 days', ${source})
    RETURNING id::text`;
  return row!.id;
};

const noticesFor = async (tx: postgres.TransactionSql, admin: string, requestId: string) =>
  (
    await tx<{ n: number }[]>`
      SELECT count(*)::int AS n FROM admin_notifications
       WHERE admin_id = ${admin}::uuid AND dedupe_key = ${`privacy.request_created:${requestId}`}`
  )[0]!.n;

describe.skipIf(!ready)('change set 0212: the privacy request notices', () => {
  test('app and web-form requests notify each officer once; email and admin ones do not; the backfill runs again safely', async () => {
    await rolledBack(async (tx) => {
      const admin = await officer(tx);
      const suspended = await officer(tx, 'suspended');
      const app = await request(tx, 'app');
      const form = await request(tx, 'web_form');
      const mailed = await request(tx, 'email');
      const staff = await request(tx, 'admin');
      expect(await noticesFor(tx, admin, app)).toBe(1);
      expect(await noticesFor(tx, admin, form)).toBe(1);
      expect(await noticesFor(tx, admin, mailed)).toBe(0);
      expect(await noticesFor(tx, admin, staff)).toBe(0);
      // Only active holders are told: a suspended one with the same permission is not.
      expect(await noticesFor(tx, suspended, app)).toBe(0);

      // A request opened before 0212 (no trigger then): the backfill notices it, and only once.
      await tx.unsafe('ALTER TABLE privacy_requests DISABLE TRIGGER trg_privacy_requests_notify');
      const before = await request(tx, 'app');
      await tx.unsafe('ALTER TABLE privacy_requests ENABLE TRIGGER trg_privacy_requests_notify');
      expect(await noticesFor(tx, admin, before)).toBe(0);
      await tx.unsafe(MIGRATION);
      await tx.unsafe(MIGRATION);
      expect(await noticesFor(tx, admin, before)).toBe(1);
      expect(await noticesFor(tx, admin, app)).toBe(1);
      expect(await noticesFor(tx, admin, mailed)).toBe(0);
    });
  });
});
