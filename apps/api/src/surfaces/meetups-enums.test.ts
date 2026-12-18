import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as contracts from '@1minitman/contracts';
import { createDatabase, type Database } from '@1minitman/db';
import { databaseReady } from '@1minitman/db/test-support';

// The MOD-13 contract value lists and ceilings equal the database's enum labels and CHECKs
// (MOD-13-API-01, P-0548): a migration that changes one of these fails here until the contract
// follows. Read from the migrated database itself, as the MOD-08 and MOD-12 pins do.

const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

describe.skipIf(!ready)('MOD-13 contract enums and ceilings equal the database values', () => {
  let admin: Database;
  beforeAll(() => {
    admin = createDatabase({
      url: url ?? '',
      surface: 'admin',
      appEnv: 'staging',
      max: 1,
      applicationName: 'mod13-enum-pins',
    });
  });
  afterAll(() => admin.close());

  const labels = async (type: string): Promise<string[]> => {
    const rows = await admin.sql<{ label: string }[]>`
      SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = ${type} ORDER BY e.enumsortorder`;
    return rows.map((row) => row.label);
  };

  /** The definitions of the CHECK constraints on `table` that name `column`. */
  const checks = async (table: string, column: string): Promise<string> => {
    const rows = await admin.sql<{ def: string }[]>`
      SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
      WHERE c.conrelid = ${table}::regclass AND c.contype = 'c'
        AND pg_get_constraintdef(c.oid) LIKE ${`%${column}%`}`;
    return rows.map((row) => row.def).join(' ');
  };
  /** The quoted labels of a CHECK list, in order. */
  const list = (def: string) => [...def.matchAll(/'([a-z_]+)'::[a-z_]+/g)].map((m) => m[1]);

  test.each([
    ['meetup_kind_t', contracts.MEETUP_KINDS],
    ['meetup_status_t', contracts.MEETUP_STATUSES],
    ['meetup_join_rule_t', contracts.MEETUP_JOIN_RULES],
    ['rsvp_status_t', contracts.RSVP_STATUSES],
    ['feeling_t', contracts.FEELINGS],
    ['trusted_status_t', contracts.TRUSTED_STATUSES],
    ['checkin_status_t', contracts.CHECKIN_STATUSES],
    ['escalation_kind_t', contracts.ESCALATION_KINDS],
  ] as const)('%s', async (type, contract) => {
    expect<string[]>([...contract]).toEqual(await labels(type));
  });

  test('the CHECK lists', async () => {
    expect(list(await checks('venues', 'category'))).toEqual([...contracts.VENUE_CATEGORIES]);
    expect(list(await checks('meetups', 'cancel_reason_code'))).toEqual([
      ...contracts.MEETUP_CANCEL_REASONS,
    ]);
    expect(list(await checks('meetup_time_proposals', 'status'))).toEqual([
      ...contracts.MEETUP_PROPOSAL_STATUSES,
    ]);
    expect(list(await checks('trusted_contacts', 'channel'))).toEqual([
      ...contracts.TRUSTED_CHANNELS,
    ]);
    expect(list(await checks('safety_checkins', 'response'))).toEqual([
      ...contracts.CHECKIN_RESPONSES,
    ]);
    expect(list(await checks('safety_escalations', 'status'))).toEqual([
      ...contracts.ESCALATION_STATUSES,
    ]);
    expect(list(await checks('safety_escalations', 'outcome'))).toEqual([
      ...contracts.ESCALATION_OUTCOMES,
    ]);
    const updates = await admin.sql<{ def: string }[]>`
      SELECT pg_get_constraintdef(c.oid) AS def FROM pg_constraint c
       WHERE c.conrelid = 'safety_escalation_updates'::regclass AND c.contype = 'c'`;
    const def = (column: string) =>
      updates.map((r) => r.def).find((d) => d.startsWith(`CHECK ((${column} = ANY`)) ?? '';
    expect(list(def('kind'))).toEqual([...contracts.ESCALATION_UPDATE_KINDS]);
    expect(list(def('contact_method'))).toEqual([...contracts.ESCALATION_CONTACT_METHODS]);
    expect(list(def('outcome'))).toEqual([...contracts.ESCALATION_STEP_OUTCOMES]);
    // The steps a PATCH writes and the kinds a member raises are subsets of the database lists.
    for (const step of contracts.ESCALATION_STEP_KINDS) {
      expect<string[]>([...contracts.ESCALATION_UPDATE_KINDS]).toContain(step);
    }
    for (const kind of contracts.HELP_KINDS) {
      expect<string[]>([...contracts.ESCALATION_KINDS]).toContain(kind);
    }
  });

  test('the ceilings are the CHECKs', async () => {
    expect(await checks('meetups', 'char_length(title)')).toContain(
      `>= ${contracts.MEETUP_TITLE_MIN}) AND (char_length(title) <= ${contracts.MEETUP_TITLE_MAX}`,
    );
    expect(await checks('meetups', 'char_length(cost_note)')).toContain(
      `<= ${contracts.MEETUP_COST_NOTE_MAX}`,
    );
    expect(await checks('meetups', 'capacity >=')).toContain(
      `>= ${contracts.MEETUP_CAPACITY_MIN}) AND (capacity <= ${contracts.MEETUP_CAPACITY_MAX}`,
    );
    expect(await checks('meetups', 'char_length(cancel_note)')).toContain(
      `<= ${contracts.MEETUP_CANCEL_NOTE_MAX}`,
    );
    expect(await checks('safety_checkins', 'snooze_count')).toContain(
      `<= ${contracts.CHECKIN_SNOOZE_CEILING}`,
    );
    expect(await checks('trusted_contacts', 'char_length(name)')).toContain(
      `>= ${contracts.TRUSTED_NAME_MIN}) AND (char_length(name) <= ${contracts.TRUSTED_NAME_MAX}`,
    );
    expect(await checks('trusted_contacts', 'char_length(relationship)')).toContain(
      `<= ${contracts.TRUSTED_RELATIONSHIP_MAX}`,
    );
    expect(await checks('venues', 'char_length(name)')).toContain(
      `>= ${contracts.VENUE_NAME_MIN}) AND (char_length(name) <= ${contracts.VENUE_NAME_MAX}`,
    );
    expect(await checks('venues', 'char_length(busy_hours_note)')).toContain(
      `<= ${contracts.VENUE_BUSY_NOTE_MAX}`,
    );
    expect(await checks('safety_escalation_updates', 'char_length(authority_name)')).toContain(
      `<= ${contracts.ESCALATION_AUTHORITY_NAME_MAX}`,
    );
    expect(await checks('safety_escalation_updates', 'char_length(authority_reference)')).toContain(
      `<= ${contracts.ESCALATION_AUTHORITY_REFERENCE_MAX}`,
    );
    expect(await checks('safety_escalation_updates', 'char_length(note)')).toContain(
      `<= ${contracts.ESCALATION_NOTE_MAX}`,
    );
    // trg_trusted_max: enforce_max_children('user_id', '3', …).
    const [trigger] = await admin.sql<{ def: string }[]>`
      SELECT pg_get_triggerdef(t.oid) AS def FROM pg_trigger t
       WHERE t.tgrelid = 'trusted_contacts'::regclass AND t.tgname = 'trg_trusted_max'`;
    expect(trigger!.def).toContain(`'${contracts.TRUSTED_CONTACTS_CEILING}'`);
  });
});
