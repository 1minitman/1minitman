import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import postgres, { type Sql } from 'postgres';
import {
  adminMfaGaps,
  auditChain,
  type AuditCheck,
  auditChecks,
  deferredFlags,
  emergencyNumbers,
  LaunchExpectationsSchema,
  marketStates,
  placeholderProductIds,
  readOnly,
  roleDrift,
} from './checks';

// P-0971 (TRX-746; MOD-19-QA-06): the launch-state audit on PostgreSQL. Other suites share this
// database, so no test assumes a global table is clean: each runs in an owner transaction that is
// rolled back, first making the state the check judges (a fixture that must fail it, or a cleaned
// state that must pass it). The example expectations file shipped for the owner is the one used.

const ownerUrl = process.env.DATABASE_MIGRATION_URL;
const owner = postgres(ownerUrl ?? '', { max: 1, onnotice: () => {} });
afterAll(() => owner.end());

const example = LaunchExpectationsSchema.parse(
  JSON.parse(
    readFileSync(join(import.meta.dir, '../../../launch-audit.expect.example.json'), 'utf8'),
  ),
);

class Rollback extends Error {}
/** `fn` as the owner in a transaction that is always rolled back; its value. */
const rolledBack = async <T>(fn: (tx: Sql) => Promise<T>): Promise<T> => {
  let value: T | undefined;
  try {
    await owner.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      value = await fn(tx as unknown as Sql);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
  return value as T;
};

const member = async (tx: Sql) => {
  const id = crypto.randomUUID();
  await tx`INSERT INTO users (id, email, first_name, status, role)
           VALUES (${id}, ${`la-${id}@example.invalid`}, 'Synthetic', 'active', 'BASIC')`;
  return id;
};

/** The launch state as production should hold it, over whatever the shared database holds. */
const launchReady = async (tx: Sql) => {
  await tx`SELECT refresh_member_role(user_id, 'launch_audit_test') FROM v_role_drift`;
  await tx`UPDATE admin_users SET status = 'suspended'
            WHERE id IN (SELECT admin_id FROM v_admin_mfa_gaps)`;
  await tx`UPDATE prices SET provider_product_id = 'store:' || id::text
            WHERE starts_with(provider_product_id, 'TBD:')`;
  const [admin] = await tx<{ id: string }[]>`
    INSERT INTO admin_users (email, full_name, display_name)
    VALUES (${`la-${crypto.randomUUID()}@example.invalid`}, 'Synthetic Admin', 'Synthetic')
    RETURNING id::text`;
  await tx`UPDATE countries SET emergency_number = coalesce(emergency_number, '112'),
                                emergency_number_verified_by = ${admin!.id}::uuid,
                                emergency_number_verified_at = now()
            WHERE iso2 IN (SELECT country FROM cities WHERE market_status IN ('live', 'beta'))`;
  await tx`UPDATE cities SET market_status = CASE
             WHEN country = 'NG' AND name = 'Lagos' THEN 'live'
             WHEN country = 'NG' THEN 'beta' ELSE 'waitlist' END
            WHERE market_status IS NOT NULL`;
  await tx`UPDATE feature_flags SET enabled = false WHERE key = ANY(${example.flagsOff}::text[])`;
};

const byName = (results: AuditCheck[]) => Object.fromEntries(results.map((r) => [r.name, r.ok]));

describe.skipIf(!ownerUrl)('launch:audit on PostgreSQL (P-0971)', () => {
  test('the audit reads in a READ ONLY transaction: a write is refused (25006)', async () => {
    const id = crypto.randomUUID();
    const refused = await readOnly(owner, async (reader) => {
      try {
        await reader`INSERT INTO users (id, email, first_name, status, role)
                     VALUES (${id}, ${`la-${id}@example.invalid`}, 'S', 'active', 'BASIC')`;
        return 'written';
      } catch (error) {
        return (error as { code?: string }).code;
      }
    }).catch((error: { code?: string }) => error.code);
    expect(refused).toBe('25006');
    expect(await owner`SELECT 1 FROM users WHERE id = ${id}`).toHaveLength(0);
  });

  test('a launch-ready database passes every check with the shipped example list', async () => {
    const results = await rolledBack(async (tx) => {
      await launchReady(tx);
      return auditChecks(tx, example);
    });
    expect(results.map((r) => r.name)).toEqual([
      'v_role_drift is empty',
      'v_admin_mfa_gaps is empty',
      'no TBD: product id on anything sold',
      'emergency numbers verified where members are',
      'the audit chain verifies',
      'market states as confirmed',
      'deferred switches off',
    ]);
    expect(results.filter((r) => !r.ok)).toEqual([]);
  });

  test('as seeded, the TBD: product ids and the unverified 112 fail', async () => {
    const results = await rolledBack(async (tx) => byName(await auditChecks(tx, example)));
    expect(results['no TBD: product id on anything sold']).toBe(false);
    expect(results['emergency numbers verified where members are']).toBe(false);
  });

  test('a member whose cached role differs fails v_role_drift', async () => {
    const result = await rolledBack(async (tx) => {
      await launchReady(tx);
      const id = await member(tx);
      await tx`UPDATE users SET role = 'CLASSIC', is_verified = true, verified_at = now() WHERE id = ${id}`;
      return roleDrift(tx);
    });
    expect(result).toMatchObject({ ok: false, detail: expect.stringContaining('1 members') });
  });

  test('an active admin with no confirmed factor fails v_admin_mfa_gaps', async () => {
    const result = await rolledBack(async (tx) => {
      await launchReady(tx);
      await tx`INSERT INTO admin_users (email, full_name, display_name, status, password_hash)
               VALUES (${`la-${crypto.randomUUID()}@example.invalid`}, 'Synthetic', 'Synthetic', 'active', 'synthetic-hash')`;
      return adminMfaGaps(tx);
    });
    expect(result).toMatchObject({ ok: false, detail: expect.stringContaining('1 admins') });
  });

  test('a TBD: id on a price on sale fails; the same on an ended price does not', async () => {
    const [onSale, ended] = await rolledBack(async (tx) => {
      await launchReady(tx);
      const [price] = await tx<{ id: string }[]>`
        SELECT pr.id::text FROM prices pr JOIN products p ON p.id = pr.product_id
         WHERE pr.is_active AND p.is_active AND (pr.valid_to IS NULL OR pr.valid_to > now())
         LIMIT 1`;
      await tx`UPDATE prices SET provider_product_id = 'TBD:x' WHERE id = ${price!.id}::uuid`;
      const sold = await placeholderProductIds(tx);
      await tx`UPDATE prices SET valid_to = now() - interval '1 second',
                                 valid_from = now() - interval '1 day'
                WHERE id = ${price!.id}::uuid`;
      return [sold, await placeholderProductIds(tx)];
    });
    expect(onSale).toMatchObject({ ok: false, detail: expect.stringContaining('1 prices') });
    expect(ended?.ok).toBe(true);
  });

  test('a beta country without a verified number fails (coordinator: beta counts)', async () => {
    const result = await rolledBack(async (tx) => {
      await launchReady(tx);
      await tx`UPDATE countries SET emergency_number_verified_by = NULL,
                                    emergency_number_verified_at = NULL WHERE iso2 = 'GH'`;
      await tx`UPDATE cities SET market_status = 'beta'
                WHERE id = (SELECT id FROM cities WHERE country = 'GH' ORDER BY id LIMIT 1)`;
      return emergencyNumbers(tx);
    });
    expect(result).toMatchObject({ ok: false, detail: expect.stringContaining('GH') });
  });

  test('the chain verifies over new rows; a tampered row fails it', async () => {
    const [intact, tampered] = await rolledBack(async (tx) => {
      await launchReady(tx);
      // Two rows written with the chain trigger on, as any audited write is.
      await tx`SET LOCAL session_replication_role = origin`;
      for (const action of ['launch_audit.test.one', 'launch_audit.test.two']) {
        await tx`INSERT INTO admin_audit_log (actor_kind, action, target_type)
                 VALUES ('system', ${action}, 'launch_audit_test')`;
      }
      const before = await auditChain(tx);
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`UPDATE admin_audit_log SET target_type = 'tampered'
                WHERE chain_seq = (SELECT max(chain_seq) FROM admin_audit_log)`;
      return [before, await auditChain(tx)];
    });
    expect(intact?.ok).toBe(true);
    expect(intact?.detail).not.toStartWith('0 rows');
    expect(tampered).toMatchObject({ ok: false, detail: expect.stringContaining('breaks at') });
  });

  test('a row written around the chain trigger (no chain_seq) fails the chain', async () => {
    const result = await rolledBack(async (tx) => {
      await launchReady(tx);
      // session_replication_role = replica (set by rolledBack): the chain trigger does not run.
      await tx`INSERT INTO admin_audit_log (actor_kind, action, target_type)
               VALUES ('system', 'launch_audit.test.unchained', 'launch_audit_test')`;
      return auditChain(tx);
    });
    expect(result).toMatchObject({
      ok: false,
      detail: expect.stringContaining('1 rows with no chain_seq'),
    });
  });

  test('market states other than the confirmed list fail, and a missing live city', async () => {
    const [moved, missing] = await rolledBack(async (tx) => {
      await launchReady(tx);
      await tx`UPDATE cities SET market_status = 'beta' WHERE country = 'NG' AND name = 'Lagos'`;
      return [
        await marketStates(tx, example.markets),
        await marketStates(tx, { ...example.markets, live: ['NG:Lagos', 'NG:Nowhere'] }),
      ];
    });
    expect(moved).toMatchObject({ ok: false, detail: expect.stringContaining('NG:Lagos is beta') });
    expect(missing).toMatchObject({
      ok: false,
      detail: expect.stringContaining('NG:Nowhere not found'),
    });
  });

  test('a deferred switch turned on fails, and one that does not exist', async () => {
    const result = await rolledBack(async (tx) => {
      await launchReady(tx);
      await tx`UPDATE feature_flags SET enabled = true WHERE key = 'calls.enabled'`;
      return deferredFlags(tx, [...example.flagsOff, 'no.such_flag']);
    });
    expect(result).toEqual({
      name: 'deferred switches off',
      ok: false,
      detail: 'calls.enabled on, no.such_flag missing',
    });
  });

  test('a check the login cannot read fails as a permission refusal; the others still run', async () => {
    const results = await rolledBack(async (tx) => {
      await launchReady(tx);
      await tx`CREATE ROLE launch_audit_probe NOLOGIN`;
      await tx`GRANT SELECT ON feature_flags TO launch_audit_probe`;
      await tx`SET LOCAL ROLE launch_audit_probe`;
      return [await roleDrift(tx), await deferredFlags(tx, example.flagsOff)];
    });
    expect(results[0]).toEqual({
      name: 'v_role_drift is empty',
      ok: false,
      detail: 'cannot read (permission)',
    });
    expect(results[1]?.ok).toBe(true);
  });
});
