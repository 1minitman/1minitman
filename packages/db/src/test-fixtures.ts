import { sql } from 'drizzle-orm';
import type { Tx } from './transactions';

// Test fixtures that write columns API code must never name (TRX-199). API tests seed through these
// and then check the seeded value appears in no response, without naming the column themselves.

/**
 * A `face_templates` row for `userId` holding `sealedRef` as the sealed template reference and
 * `fingerprint` as the de-duplication fingerprint. Call it in an owner or worker transaction.
 */
export const insertFaceTemplateFixture = async (
  tx: Pick<Tx, 'execute'>,
  input: { userId: string; vendor: string; sealedRef: Uint8Array; fingerprint: Uint8Array },
): Promise<void> => {
  await tx.execute(sql`
    INSERT INTO face_templates (user_id, vendor, vendor_template_ref_enc, dedupe_fingerprint)
    VALUES (${input.userId}, ${input.vendor}, ${Buffer.from(input.sealedRef)},
            ${Buffer.from(input.fingerprint)})`);
};

// Remote config in tests (P-0480). Keys come from migrations, and only the owner login changes a
// value outside the console's approval path; the app logins read config but never write it. A test
// that needs another value sets it here, as the owner (`DATABASE_MIGRATION_URL`), and gets the old
// value back afterwards, even when the test fails. A test that only needs the value inside one
// transaction can instead run that transaction as the owner, change the value, and then
// `SET LOCAL ROLE` to the app login under test; the rollback puts it back.

/** The advisory lock a config change holds for `key`, so two files changing one key take turns. */
const configLockKey = (key: string) => `test-config:${key}`;

/**
 * Runs `run` with each key of `values` set to its value, as the owner, and puts every old value
 * back afterwards. The values are committed, so other connections read them too; a lock per key
 * (held on the owner connection until the values are back) makes a second test changing the same
 * key wait for this one. Every key must exist already: a missing one is refused, never added.
 */
export const withRemoteConfigForTest = async <T>(
  values: Readonly<Record<string, unknown>>,
  run: () => Promise<T>,
  url: string | undefined = process.env.DATABASE_MIGRATION_URL,
): Promise<T> => {
  const { default: postgres } = await import('postgres');
  const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
  const keys = Object.keys(values).sort();
  // Values travel as JSON text cast through text: a key that is not set holds JSON null, which a
  // bound null would send as SQL NULL (refused by the NOT NULL column), and a parameter typed
  // jsonb would be JSON-encoded a second time (7 stored as the string "7").
  const held: { key: string; text: string }[] = [];
  try {
    for (const key of keys) {
      await owner`SELECT pg_advisory_lock(hashtextextended(${configLockKey(key)}, 0))`;
    }
    for (const key of keys) {
      const [row] = await owner<{ text: string }[]>`
        SELECT value::text AS text FROM remote_config WHERE key = ${key}`;
      if (!row) throw new Error(`withRemoteConfigForTest: remote_config has no key ${key}`);
      held.push({ key, text: row.text });
    }
    for (const key of keys) {
      await owner`
        UPDATE remote_config SET value = ${JSON.stringify(values[key] ?? null)}::text::jsonb
         WHERE key = ${key}`;
    }
    return await run();
  } finally {
    for (const { key, text } of held) {
      await owner`UPDATE remote_config SET value = ${text}::text::jsonb WHERE key = ${key}`;
    }
    await owner`SELECT pg_advisory_unlock_all()`;
    await owner.end();
  }
};
