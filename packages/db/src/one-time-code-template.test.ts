import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { inArray, sql } from 'drizzle-orm';
import { createDatabase, type Database } from './client';
import { enqueueNotification } from './notification-outbox';
import * as schema from './schema';
import { databaseReady } from './test-env';
import { type Tx, withAdminTx } from './transactions';

// MOD-11-DB-01a: migration 0023 (GAP-MOD03-24, GAP-MOD11-12; TRX-146) on a real PostgreSQL 16
// (`pnpm services:up && pnpm db:migrate && pnpm db:roles`). Every row written here is synthetic
// and rolled back.
const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

class Rollback<T> extends Error {
  constructor(readonly value: T) {
    super('roll back the test rows');
  }
}

describe.skipIf(!ready)('the one-time code e-mail (migration 0023)', () => {
  let admin: Database;
  const rolledBack = <T>(fn: (tx: Tx) => Promise<T>): Promise<T> =>
    withAdminTx(admin, async (tx) => {
      throw new Rollback(await fn(tx));
    }).catch((e: unknown) => {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    });

  beforeAll(() => {
    admin = createDatabase({ url: url ?? '', surface: 'admin', appEnv: 'local', max: 2 });
  });
  afterAll(async () => {
    await admin.close();
  });

  test('N39 is a required security e-mail that is never held for quiet hours and has no button', async () => {
    const rows = await admin.sql<Record<string, unknown>[]>`
      SELECT code, category_key, channels::text, required_channels::text, bypass_quiet_hours,
             deep_link, email_template, title_key, body_key, is_active
      FROM notification_templates WHERE code = 'N39'`;
    expect([...rows]).toEqual([
      {
        code: 'N39',
        category_key: 'security',
        channels: '{email}',
        required_channels: '{email}',
        bypass_quiet_hours: true,
        deep_link: 'none',
        email_template: 'one_time_code',
        title_key: 'n39.title',
        body_key: 'n39.body',
        is_active: true,
      },
    ]);
  });

  test('its en copy is published; the subject never holds the code', async () => {
    const rows = await admin.sql<{ key: string; value: string; status: string; is_icu: boolean }[]>`
      SELECT key, value, status, is_icu FROM i18n_strings
       WHERE key IN ('n39.title', 'n39.body') AND locale = 'en' ORDER BY key`;
    expect(rows.map((r) => [r.key, r.status, r.is_icu])).toEqual([
      ['n39.body', 'published', true],
      ['n39.title', 'published', false],
    ]);
    const [body, title] = rows;
    expect(body!.value).toContain('{code}');
    expect(body!.value).toContain('{minutes}');
    expect(title!.value).not.toContain('{');
  });

  test('a member gets one e-mail row; a sign-up address gets one as a signup recipient', async () => {
    const written = await rolledBack(async (tx) => {
      const [user] = await tx.execute<{ id: string }>(sql`
        INSERT INTO users (email, first_name, status, onboarding_step, locale)
        VALUES ('n39.member@example.test', 'Synthetic', 'active', 10, 'en') RETURNING id::text AS id`);
      const member = await enqueueNotification(tx, {
        templateCode: 'N39',
        recipient: { kind: 'member', userId: user!.id },
        dedupeKey: 'otp:synthetic-1',
      });
      const signup = await enqueueNotification(tx, {
        templateCode: 'N39',
        recipient: {
          kind: 'signup',
          channel: 'email',
          addressEncrypted: new Uint8Array([1, 2, 3]),
          addressHash: new Uint8Array(32).fill(9),
        },
        locale: 'en',
        dedupeKey: 'otp:synthetic-2',
      });
      return tx
        .select({
          recipient_kind: schema.notifications.recipientKind,
          channel: schema.notifications.channel,
        })
        .from(schema.notifications)
        .where(inArray(schema.notifications.id, [...member.ids, ...signup.ids]))
        .orderBy(schema.notifications.recipientKind);
    });
    expect(written).toEqual([
      { recipient_kind: 'member', channel: 'email' },
      { recipient_kind: 'signup', channel: 'email' },
    ]);
  });

  test('the database refuses a signup recipient off e-mail and still refuses unknown kinds', async () => {
    const insert = (kind: string, channel: string) =>
      rolledBack((tx) =>
        tx.execute(sql`
          INSERT INTO notifications (template_code, channel, recipient_kind, recipient_enc, recipient_hash, locale)
          VALUES ('N39', ${channel}::notif_channel_t, ${kind}, '\\x01'::bytea, decode(repeat('09', 32), 'hex'), 'en')`),
      );
    const refusedBy = (query: Promise<unknown>) =>
      query.then(
        () => 'accepted',
        (error: unknown) =>
          (error as { cause?: { constraint_name?: string } }).cause?.constraint_name ??
          String(error),
      );
    expect(await refusedBy(insert('signup', 'email'))).toBe('accepted');
    expect(await refusedBy(insert('signup', 'sms'))).toBe('ck_notifications_signup_email');
    expect(await refusedBy(insert('admin', 'sms'))).toBe('ck_notifications_admin_email');
    expect(await refusedBy(insert('robot', 'email'))).toBe('notifications_recipient_kind_check');
    // A signup row, like every non-member row, needs the sealed address and its hash.
    const bare = await refusedBy(
      rolledBack((tx) =>
        tx.execute(sql`
          INSERT INTO notifications (template_code, channel, recipient_kind, locale)
          VALUES ('N39', 'email', 'signup', 'en')`),
      ),
    );
    expect(bare).toBe('ck_notifications_recipient');
  });
});
