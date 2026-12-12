import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as contracts from '@1minitman/contracts';
import { createDatabase, type Database } from '@1minitman/db';
import { databaseReady } from '@1minitman/db/test-support';

// The MOD-08 contract value lists equal the database's enum labels and CHECK lists
// (MOD-08-API-01, P-0439). The database package has no MOD-08 models yet, so the labels are read
// from the migrated database itself: a migration that changes one of these fails here until the
// contract follows.

const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

describe.skipIf(!ready)('MOD-08 contract enums equal the database values', () => {
  let admin: Database;
  beforeAll(() => {
    admin = createDatabase({
      url: url ?? '',
      surface: 'admin',
      appEnv: 'staging',
      max: 1,
      applicationName: 'mod08-enum-pins',
    });
  });
  afterAll(() => admin.close());

  const labels = async (type: string): Promise<string[]> => {
    const rows = await admin.sql<{ label: string }[]>`
      SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = ${type} ORDER BY e.enumsortorder`;
    return rows.map((row) => row.label);
  };

  /** The quoted values of the one CHECK constraint on `table` that names `column`. */
  const checkValues = async (table: string, column: string): Promise<string[]> => {
    const rows = await admin.sql<{ def: string }[]>`
      SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
      WHERE c.conrelid = ${table}::regclass AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) LIKE ${`%(${column} %`}`;
    expect(rows.length).toBe(1);
    return [...(rows[0]?.def ?? '').matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1] ?? '');
  };

  test.each([
    ['intro_status_t', contracts.INTRO_STATUSES],
    ['intro_decision_t', contracts.INTRO_DECISIONS],
    ['prompt_answer_kind_t', contracts.INTRO_MESSAGE_KINDS],
    ['conversation_kind_t', contracts.CONVERSATION_KINDS],
    ['conversation_state_t', contracts.CONVERSATION_STATES],
    ['message_kind_t', contracts.MESSAGE_KINDS],
    ['safety_verdict_t', contracts.SAFETY_VERDICTS],
    ['send_failure_t', contracts.SEND_FAILURE_REASONS],
    ['dm_kind_t', contracts.DM_KINDS],
    ['dm_status_t', contracts.DM_STATUSES],
    ['call_kind_t', contracts.CALL_KINDS],
    ['call_status_t', contracts.CALL_STATUSES],
    ['feeling_t', contracts.FEELINGS],
  ] as const)('%s', async (type, contract) => {
    expect<string[]>([...contract]).toEqual(await labels(type));
  });

  test.each([
    ['intro_sessions', 'outcome', contracts.INTRO_OUTCOMES],
    ['conversations', 'opened_via', contracts.CONVERSATION_OPENED_VIA],
    ['conversation_participants', 'read_only_reason', contracts.READ_ONLY_REASONS],
  ] as const)('%s.%s CHECK', async (table, column, contract) => {
    expect<string[]>([...contract]).toEqual(await checkValues(table, column));
  });

  test('conversations.closed_reason CHECK, with `expired` from migration 0072 (GAP-MOD08-20)', async () => {
    // Until 0072 is on this database the CHECK lacks `expired`; the contract already carries it.
    const database = await checkValues('conversations', 'closed_reason');
    const expected = database.includes('expired') ? database : [...database, 'expired'];
    expect<string[]>([...contracts.CONVERSATION_CLOSED_REASONS]).toEqual(expected);
  });
});

describe('MOD-08 contract subsets', () => {
  test('the sendable and stored subsets are values of their full lists', () => {
    for (const kind of contracts.SENDABLE_MESSAGE_KINDS)
      expect(contracts.MESSAGE_KINDS).toContain(kind);
    for (const v of contracts.STORED_SAFETY_VERDICTS)
      expect(contracts.SAFETY_VERDICTS).toContain(v);
    expect(contracts.STORED_SAFETY_VERDICTS).not.toContain('blocked');
    for (const f of contracts.CALL_FEELINGS) expect(contracts.FEELINGS).toContain(f);
    expect(contracts.CALL_FEELINGS).not.toContain('noshow');
    for (const s of contracts.REQUEST_LISTS) expect(contracts.DM_STATUSES).toContain(s);
  });
});
