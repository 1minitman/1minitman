import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import * as contracts from '@1minitman/contracts';
import { createDatabase, type Database } from '@1minitman/db';
import { databaseReady } from '@1minitman/db/test-support';

// The MOD-12 contract value lists and ceilings equal the database's enum labels and CHECKs
// (MOD-12-API-01, P-0533): a migration that changes one of these fails here until the contract
// follows. Read from the migrated database itself, as the MOD-08 pins do.

const url = process.env.ADMIN_DATABASE_URL;
const ready = databaseReady({ ADMIN_DATABASE_URL: url });

describe.skipIf(!ready)('MOD-12 contract enums and ceilings equal the database values', () => {
  let admin: Database;
  beforeAll(() => {
    admin = createDatabase({
      url: url ?? '',
      surface: 'admin',
      appEnv: 'staging',
      max: 1,
      applicationName: 'mod12-enum-pins',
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

  test.each([
    ['group_join_rule_t', contracts.GROUP_JOIN_RULES],
    ['group_post_rule_t', contracts.GROUP_POST_RULES],
    ['group_status_t', contracts.GROUP_STATUSES],
    ['group_role_t', contracts.GROUP_ROLES],
    ['group_member_status_t', contracts.GROUP_MEMBER_STATUSES],
    ['invite_status_t', contracts.GROUP_INVITE_STATUSES],
    ['message_kind_t', contracts.GROUP_MESSAGE_KINDS],
  ] as const)('%s', async (type, contract) => {
    expect<string[]>([...contract]).toEqual(await labels(type));
  });

  test('groups.topic: the CHECK list', async () => {
    const def = await checks('groups', 'topic');
    expect([...def.matchAll(/'([a-z_]+)'::text/g)].map((m) => m[1])).toEqual([
      ...contracts.GROUP_TOPICS,
    ]);
  });

  test('the ceilings are the CHECKs', async () => {
    const seen = {
      name: await checks('groups', 'char_length(name)'),
      description: await checks('groups', 'char_length(description)'),
      maxMembers: await checks('groups', 'max_members >='),
      icon: await checks('groups', 'icon_key'),
      rule: await checks('group_rules', 'char_length(text)'),
      position: await checks('group_rules', 'position'),
      body: await checks('group_messages', 'char_length(body)'),
      emoji: await checks('group_message_reactions', 'char_length(emoji)'),
    };
    expect(seen.name).toContain(
      `>= ${contracts.GROUP_NAME_MIN}) AND (char_length(name) <= ${contracts.GROUP_NAME_MAX}`,
    );
    expect(seen.description).toContain(`<= ${contracts.GROUP_DESCRIPTION_MAX}`);
    expect(seen.maxMembers).toContain(`<= ${contracts.GROUP_MAX_MEMBERS_CEILING}`);
    expect(seen.icon).toContain(contracts.GROUP_ICON_KEY_PATTERN.source);
    expect(seen.rule).toContain(
      `>= ${contracts.GROUP_RULE_MIN}) AND (char_length(text) <= ${contracts.GROUP_RULE_MAX}`,
    );
    expect(seen.position).toContain(`<= ${contracts.GROUP_RULES_MAX}`);
    expect(seen.body).toContain(`<= ${contracts.GROUP_MESSAGE_BODY_CEILING}`);
    expect(seen.emoji).toContain(`<= ${contracts.GROUP_REACTION_EMOJI_MAX}`);
  });
});
