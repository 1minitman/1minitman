import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { ADMIN_ALERT_RULES } from './schema/admin';
import { databaseReady } from './test-env';

// Proves migration 0041_trusted_device_enforcement.sql (MOD-01-API-followup-trusted-device-
// enforcement, P-0330; GAP-MOD01-59, TRX-186) on a real database: the enforcement switch is a
// bool and off, the role list keeps AD-03's seed, and the alert rule CHECK takes
// `new_trusted_device` and nothing outside the list. Writes only inside rolled-back transactions.
const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

afterAll(async () => {
  await owner.end();
});

class Rollback extends Error {}

/** Inserts an alert of this rule in a transaction that is always undone; the error, if any. */
const tryRule = async (rule: string): Promise<string | null> => {
  let failure = null as string | null;
  await owner
    .begin(async (tx) => {
      try {
        await tx`INSERT INTO admin_security_alerts (rule, evidence) VALUES (${rule}, '{}'::jsonb)`;
      } catch (error) {
        failure = (error as { constraint_name?: string }).constraint_name ?? String(error);
      }
      throw new Rollback();
    })
    .catch((error: unknown) => {
      if (!(error instanceof Rollback)) throw error;
    });
  return failure;
};

describe.skipIf(!ready)('migration 0041: trusted-device enforcement', () => {
  test('the switch is a bool, off, in the admin group; the role list keeps AD-03', async () => {
    const rows = await owner<
      { key: string; value: unknown; value_type: string; group_key: string }[]
    >`
      SELECT key, value, value_type, group_key FROM remote_config
       WHERE key IN ('admin.trusted_device_enforcement', 'admin.trusted_device_required_roles')
       ORDER BY key`;
    expect([...rows]).toEqual([
      {
        key: 'admin.trusted_device_enforcement',
        value: false,
        value_type: 'bool',
        group_key: 'admin',
      },
      {
        key: 'admin.trusted_device_required_roles',
        value: ['super_admin', 'finance', 'trust_safety_lead', 'privacy_officer'],
        value_type: 'json',
        group_key: 'admin',
      },
    ]);
  });

  test('the alert rule CHECK takes every rule of the schema list, new_trusted_device too, and no other', async () => {
    expect(ADMIN_ALERT_RULES).toContain('new_trusted_device');
    for (const rule of ADMIN_ALERT_RULES) expect(await tryRule(rule)).toBeNull();
    expect(await tryRule('new_device')).toBe('admin_security_alerts_rule_check');
  });
});
