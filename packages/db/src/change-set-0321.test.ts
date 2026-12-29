import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0321_abuse_limits_low.sql (P-1051, TRX-827): the nine policies with their
// values (code checks per address, call starts per member, story shares per address, each website
// form's own cap), fail_closed on the caps of paid sends, the SMS caps' wider wording, and
// waitlist_join keeping one live entry per address. The file then runs a second time in an owner
// transaction that is rolled back, and changes nothing.

const urls = { owner: process.env.DATABASE_MIGRATION_URL, api: process.env.DATABASE_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.owner ?? '', { max: 1, onnotice: () => {} });
afterAll(() => owner.end({ timeout: 5 }));

const migration = readFileSync(
  new URL('../migrations/0321_abuse_limits_low.sql', import.meta.url),
  'utf8',
);

class Rollback extends Error {}
type Tx = postgres.TransactionSql;

const rolledBack = async <T>(body: (tx: Tx) => Promise<T>): Promise<T> => {
  let result!: T;
  try {
    await owner.begin(async (tx) => {
      result = await body(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return result;
};

const NEW_KEYS = [
  'calls.user',
  'otp.verify.ip',
  'public.forms.careers_apply',
  'public.forms.contact',
  'public.forms.investor_contact',
  'public.forms.newsletter',
  'public.forms.story_submission',
  'public.forms.waitlist',
  'stories.partner_mail',
];

type Policy = {
  key: string;
  scope: string;
  max: number;
  window: number;
  lockout: number | null;
  closed: boolean;
  active: boolean;
};

const policies = (tx: Tx | typeof owner, keys: readonly string[]) =>
  tx<Policy[]>`
    SELECT key, scope, max_requests AS max, window_seconds AS window, lockout_seconds AS lockout,
           fail_closed AS closed, is_active AS active
      FROM rate_limit_policies WHERE key = ANY(${keys as string[]}) ORDER BY key`;

const hash = (n: number) => Buffer.alloc(32, n);

describe.skipIf(!ready)('migration 0321: the low-row abuse limits', () => {
  test('the nine policies, with their scope, limit and window, active, no lockout', async () => {
    expect((await policies(owner, NEW_KEYS)).map(({ closed: _closed, ...p }) => p)).toEqual([
      { key: 'calls.user', scope: 'account', max: 20, window: 3600, lockout: null, active: true },
      { key: 'otp.verify.ip', scope: 'ip', max: 50, window: 900, lockout: null, active: true },
      {
        key: 'public.forms.careers_apply',
        scope: 'ip',
        max: 4,
        window: 3600,
        lockout: null,
        active: true,
      },
      {
        key: 'public.forms.contact',
        scope: 'ip',
        max: 6,
        window: 3600,
        lockout: null,
        active: true,
      },
      {
        key: 'public.forms.investor_contact',
        scope: 'ip',
        max: 3,
        window: 3600,
        lockout: null,
        active: true,
      },
      {
        key: 'public.forms.newsletter',
        scope: 'ip',
        max: 3,
        window: 3600,
        lockout: null,
        active: true,
      },
      {
        key: 'public.forms.story_submission',
        scope: 'ip',
        max: 3,
        window: 3600,
        lockout: null,
        active: true,
      },
      {
        key: 'public.forms.waitlist',
        scope: 'ip',
        max: 3,
        window: 3600,
        lockout: null,
        active: true,
      },
      {
        key: 'stories.partner_mail',
        scope: 'ip',
        max: 3,
        window: 86400,
        lockout: null,
        active: true,
      },
    ]);
  });

  test('the caps of paid sends fail closed; the code-check cap fails open', async () => {
    const rows = await policies(owner, NEW_KEYS);
    expect(rows.filter((p) => p.closed).map((p) => p.key)).toEqual(
      NEW_KEYS.filter((key) => key !== 'otp.verify.ip'),
    );
    expect(rows.find((p) => p.key === 'otp.verify.ip')!.closed).toBe(false);
    // The overall form cap keeps its own setting (P-1050 left it open).
    const [forms] = await policies(owner, ['public.forms']);
    expect(forms).toMatchObject({ scope: 'ip', max: 10, window: 3600, closed: false });
  });

  test('sms.country and sms.global name the phone sign-in and trusted-contact sends; values unchanged', async () => {
    const rows = await owner<
      { key: string; applies: string; description: string; max: number; closed: boolean }[]
    >`
      SELECT key, applies_to AS applies, description, max_requests AS max, fail_closed AS closed
        FROM rate_limit_policies WHERE key IN ('sms.country', 'sms.global') ORDER BY key`;
    expect(rows.map((r) => [r.key, r.max, r.closed])).toEqual([
      ['sms.country', 200, true],
      ['sms.global', 1000, true],
    ]);
    for (const row of rows) {
      expect(row.applies).toContain('/v1/auth/phone/start');
      expect(row.applies).toContain('/v1/me/trusted-contacts');
      expect(row.description).toContain('trusted-contact');
    }
  });

  test('waitlist_join: an address with a live entry joins no second city and is due no second W01', async () => {
    const out = await rolledBack(async (tx) => {
      await tx`
        INSERT INTO countries (iso2, name_key, dial_code)
        VALUES ('QW', 'country.qw', '+999') ON CONFLICT (iso2) DO NOTHING`;
      await tx.unsafe('SET LOCAL ROLE app_api');
      const join = async (who: number, city: string) => {
        const [row] = await tx<{ outcome: string; confirm_due: boolean }[]>`
          SELECT outcome, confirm_due FROM waitlist_join(
            ${crypto.randomUUID()}::uuid, 'email', ${hash(who)}, ${Buffer.from('sealed')},
            NULL::int, ${city}, 'QW', 'en'::app_locale, false, ${hash(100 + who)}, NULL, NULL,
            'web', '/waitlist', ${hash(7)}, 'v1')`;
        return row!;
      };
      const first = await join(41, 'Firsttown');
      const otherCity = await join(41, 'Secondtown');
      const otherAddress = await join(42, 'Secondtown');
      await tx.unsafe('RESET ROLE');
      const counts = await tx<{ who: number; n: number }[]>`
        SELECT get_byte(identifier_hash, 0) AS who, count(*)::int AS n FROM waitlist_entries
         WHERE identifier_hash IN (${hash(41)}, ${hash(42)})
         GROUP BY identifier_hash ORDER BY 1`;
      return { first, otherCity, otherAddress, counts: [...counts] };
    });
    expect(out.first).toEqual({ outcome: 'submitted', confirm_due: true });
    expect(out.otherCity).toEqual({ outcome: 'submitted', confirm_due: false });
    expect(out.otherAddress).toEqual({ outcome: 'submitted', confirm_due: true });
    expect(out.counts).toEqual([
      { who: 41, n: 1 },
      { who: 42, n: 1 },
    ]);
  });

  test('raise_sms_cap_alert: one ops notice per jobs.read holder per cap, subject and window; app_api may call it', async () => {
    const out = await rolledBack(async (tx) => {
      const [admin] = await tx<{ id: string }[]>`
        INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
        VALUES (${`o0321-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Ops', 'Synthetic',
                'active', 'synthetic-not-a-real-hash', now())
        RETURNING id::text`;
      const [role] = await tx<{ id: string }[]>`
        INSERT INTO admin_roles (key, name, description)
        VALUES ('t_smscap_ops', 'Test 0321', 'sms cap notice proof role') RETURNING id::text`;
      await tx`INSERT INTO admin_role_permissions (role_id, permission_key)
               VALUES (${role!.id}::uuid, 'jobs.read')`;
      await tx`INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
               VALUES (${admin!.id}::uuid, ${role!.id}::uuid, 'global')`;
      // Three active admins who must get nothing: one whose role lacks jobs.read, one whose
      // jobs.read role was revoked, one whose jobs.read role has expired.
      const other = async (label: string) =>
        (
          await tx<{ id: string }[]>`
            INSERT INTO admin_users (email, full_name, display_name, status, password_hash, password_set_at)
            VALUES (${`o0321-${label}-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Other',
                    'Synthetic', 'active', 'synthetic-not-a-real-hash', now())
            RETURNING id::text`
        )[0]!.id;
      const [plainRole] = await tx<{ id: string }[]>`
        INSERT INTO admin_roles (key, name, description)
        VALUES ('t_smscap_plain', 'Test 0321 plain', 'no jobs.read') RETURNING id::text`;
      await tx`INSERT INTO admin_role_permissions (role_id, permission_key)
               VALUES (${plainRole!.id}::uuid, 'audit.read')`;
      const plain = await other('plain');
      const revoked = await other('revoked');
      const expired = await other('expired');
      await tx`INSERT INTO admin_user_roles (admin_id, role_id, scope_kind)
               VALUES (${plain}::uuid, ${plainRole!.id}::uuid, 'global')`;
      await tx`INSERT INTO admin_user_roles (admin_id, role_id, scope_kind, revoked_at)
               VALUES (${revoked}::uuid, ${role!.id}::uuid, 'global', now())`;
      await tx`INSERT INTO admin_user_roles (admin_id, role_id, scope_kind, granted_at, expires_at)
               VALUES (${expired}::uuid, ${role!.id}::uuid, 'global',
                       now() - interval '2 days', now() - interval '1 day')`;
      await tx.unsafe('SET LOCAL ROLE app_api');
      const raise = async (policy: string, subject: string, at: string) =>
        (
          await tx<{ n: number }[]>`
            SELECT raise_sms_cap_alert(${policy}, ${subject}, ${at}::timestamptz) AS n`
        )[0]!.n;
      const first = await raise('sms.global', 'all', '2026-12-26T00:00:00Z');
      const again = await raise('sms.global', 'all', '2026-12-26T00:00:00Z');
      const nextWindow = await raise('sms.global', 'all', '2026-12-27T00:00:00Z');
      const country = await raise('sms.country', 'NG', '2026-12-26T00:00:00Z');
      await tx.unsafe('RESET ROLE');
      const notices = await tx<{ type: string; priority: number; title: string }[]>`
        SELECT type, priority, title FROM admin_notifications
         WHERE admin_id = ${admin!.id}::uuid ORDER BY created_at, title`;
      const [grants] = await tx<{ api: boolean; worker: boolean; definer: boolean }[]>`
        SELECT has_function_privilege('app_api', p.oid, 'EXECUTE') AS api,
               has_function_privilege('app_worker', p.oid, 'EXECUTE') AS worker,
               p.prosecdef AS definer
          FROM pg_proc p
         WHERE p.oid = 'raise_sms_cap_alert(text, text, timestamptz)'::regprocedure`;
      const [others] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM admin_notifications
         WHERE admin_id IN (${plain}::uuid, ${revoked}::uuid, ${expired}::uuid)`;
      return {
        first,
        again,
        nextWindow,
        country,
        notices: [...notices],
        grants,
        others: others!.n,
      };
    });
    expect(out.first).toBeGreaterThanOrEqual(1);
    expect(out.again).toBe(0);
    expect(out.nextWindow).toBe(out.first);
    expect(out.country).toBe(out.first);
    expect(out.notices.map((n) => n.title).sort()).toEqual([
      'SMS cap reached: sms.country NG',
      'SMS cap reached: sms.global all',
      'SMS cap reached: sms.global all',
    ]);
    expect(out.notices.every((n) => n.type === 'ops.sms_cap_reached' && n.priority === 1)).toBe(
      true,
    );
    expect(out.grants).toEqual({ api: true, worker: false, definer: true });
    // No notice for an admin without jobs.read, or whose jobs.read role is revoked or expired.
    expect(out.others).toBe(0);
  });

  test('raise_sms_cap_alert refuses another policy or a malformed subject', async () => {
    const states = await rolledBack(async (tx) => {
      const out: string[] = [];
      for (const [policy, subject] of [
        ['otp.send', 'all'],
        ['sms.country', 'all'],
        ['sms.global', 'NG'],
      ] as const) {
        try {
          await tx.savepoint((sp) => sp`SELECT raise_sms_cap_alert(${policy}, ${subject}, now())`);
          out.push('ok');
        } catch (error) {
          out.push((error as { code?: string }).code ?? 'error');
        }
      }
      return out;
    });
    expect(states).toEqual(['22023', '22023', '22023']);
  });

  test('a second run changes nothing', async () => {
    const snapshot = async (tx: Tx) => ({
      policies: await tx`
        SELECT key, scope, max_requests, window_seconds, lockout_seconds, applies_to, description,
               fail_closed, is_active, algorithm FROM rate_limit_policies
         WHERE key = ANY(${[...NEW_KEYS, 'sms.country', 'sms.global']}) ORDER BY key`,
      join: await tx`
        SELECT p.proname, md5(pg_get_functiondef(p.oid)) AS def, proacl::text AS acl,
               obj_description(p.oid, 'pg_proc') AS comment
          FROM pg_proc p WHERE p.proname IN ('waitlist_join', 'raise_sms_cap_alert')
         ORDER BY p.proname`,
    });
    // Run once first: a later migration (0342, P-1178) redefines waitlist_join, so the state to
    // compare against is this migration's own, not the newest one's.
    const { before, after } = await rolledBack(async (tx) => {
      await tx.unsafe(migration);
      const before = await snapshot(tx);
      await tx.unsafe(migration);
      return { before, after: await snapshot(tx) };
    });
    expect(after).toEqual(before);
  });
});
