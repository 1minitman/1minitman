import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Proves migration 0083_intro_expired_announce.sql (MOD-08-WRK-followup-intro-expired-announce,
// P-0467, TRX-256): the announcement column and the partial index the expiry sweep reads.

const urls = { migration: process.env.DATABASE_MIGRATION_URL };
const ready = databaseReady(urls);
const owner = postgres(urls.migration ?? '', { max: 1, onnotice: () => {} });

describe.skipIf(!ready)('migration 0083: announcing expired intros', () => {
  afterAll(async () => {
    await owner.end();
  });

  test('intro_sessions.decided_announced_at is a nullable timestamptz', async () => {
    const [column] = await owner<{ type: string; nullable: string; fallback: string | null }[]>`
      SELECT data_type AS type, is_nullable AS nullable, column_default AS fallback
        FROM information_schema.columns
       WHERE table_name = 'intro_sessions' AND column_name = 'decided_announced_at'`;
    expect(column).toEqual({ type: 'timestamp with time zone', nullable: 'YES', fallback: null });
    // Its comment says it records expiry announcements only (coordinator, 13 Dec 2026).
    const [described] = await owner<{ text: string | null }[]>`
      SELECT col_description('intro_sessions'::regclass, a.attnum) AS text
        FROM pg_attribute a
       WHERE a.attrelid = 'intro_sessions'::regclass AND a.attname = 'decided_announced_at'`;
    expect(described?.text).toStartWith('Expiry announcements only');
  });

  test('the sweep’s index covers only expired sessions not yet announced', async () => {
    const [index] = await owner<{ definition: string }[]>`
      SELECT pg_get_indexdef(i.indexrelid) AS definition
        FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
       WHERE c.relname = 'idx_intro_sessions_expired_unannounced'`;
    expect(index?.definition).toContain('ON public.intro_sessions');
    expect(index?.definition).toContain(`status = 'expired'`);
    expect(index?.definition).toContain('decided_announced_at IS NULL');
  });

  test('the backfill marks sessions already expired as announced, at their last update', async () => {
    // The file is safe to run twice: run it again over one expired, unannounced session of this
    // test's own, then remove the session's members.
    const run = crypto.randomUUID().slice(0, 8);
    const [a, b] = (
      await owner<{ id: string }[]>`
        INSERT INTO users (email, first_name, last_name, status, onboarding_step)
        VALUES (${`ann.${run}.1@example.test`}, 'Synthetic', 'Member', 'active', 10),
               (${`ann.${run}.2@example.test`}, 'Synthetic', 'Member', 'active', 10)
        RETURNING id::text AS id`
    )
      .map((r) => r.id)
      .sort() as [string, string];
    try {
      const [match] = await owner<{ id: string }[]>`
        INSERT INTO matches (user_a, user_b, kind, intro_expires_at)
        VALUES (${a}::uuid, ${b}::uuid, 'match', now()) RETURNING id::text AS id`;
      const [session] = await owner<{ id: string; updated: string }[]>`
        INSERT INTO intro_sessions (match_id, user_a, user_b, status, outcome, expires_at)
        VALUES (${match!.id}::uuid, ${a}::uuid, ${b}::uuid, 'expired', 'expired', now())
        RETURNING id::text AS id, updated_at::text AS updated`;
      const file = await Bun.file(
        new URL('../migrations/0083_intro_expired_announce.sql', import.meta.url),
      ).text();
      await owner.unsafe(file);
      const [row] = await owner<{ announced: string | null }[]>`
        SELECT decided_announced_at::text AS announced FROM intro_sessions
         WHERE id = ${session!.id}::uuid`;
      expect(row!.announced).toBe(session!.updated);
    } finally {
      await owner`DELETE FROM users WHERE email LIKE ${`ann.${run}.%`}`;
    }
  });
});
