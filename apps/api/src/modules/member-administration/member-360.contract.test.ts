import { describe, expect, test } from 'bun:test';
import {
  MEMBER_360_SECTIONS,
  MEMBER_360_TAB_SCHEMAS,
  MEMBER_360_TABS_03A,
  Member360Schema,
  type Member360Tab,
} from '@1minitman/contracts';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  headerBanners,
  overviewItems,
  PLAN_ROWS,
  SEEDED_OVERVIEW_ITEMS,
  TAB_SOURCES,
  type Member360Part,
} from './domain/member-360';
import { partQueries, SECTION_SPECS, sectionQuery } from './infrastructure/member-360-store';

// MOD-05-API-03a, plan §4.3 rule 6 ("each tab reads the tables listed for it and nothing else;
// contract test on the response schema") and rule 5 at the level of the SQL. No database: the
// queries are built and read as text.

const ROOT = new URL('../../../../../', import.meta.url);
const PLAN = 'docs/execution/1MM-EXE-MOD-05-MEMBER-ADMINISTRATION.md';
const MEMBER = '00000000-0000-4000-8000-000000000000';
const dialect = new PgDialect();
const text = (query: Parameters<PgDialect['sqlToQuery']>[0]) => dialect.sqlToQuery(query).sql;

/** The tables a query reads: every name after FROM or JOIN (not `extract(epoch FROM a.col)`). */
const tablesIn = (sqlText: string): string[] =>
  [
    ...new Set(
      [...sqlText.matchAll(/\b(?:FROM|JOIN)\s+([a-z_][a-z0-9_]*)\b(?![.(\w])/gi)].map((m) => m[1]!),
    ),
  ].sort();

/** §3.2's A10 table: each row's label and its "Tables" cell, columns in brackets dropped. */
const planTables = async (): Promise<Map<string, string[]>> => {
  const doc = await Bun.file(new URL(PLAN, ROOT).pathname).text();
  const start = doc.indexOf('**A10 · Member 360**');
  const section = doc.slice(start, doc.indexOf('**A11 ·', start));
  const rows = new Map<string, string[]>();
  for (const line of section.split('\n')) {
    if (!line.startsWith('| ') || line.startsWith('| Tab ') || line.startsWith('| ---')) continue;
    const cells = line
      .slice(1, -1)
      .split(/(?<!\\)\|/)
      .map((cell) => cell.trim());
    const tables = (cells[2] ?? '').replace(/\([^)]*\)/g, '');
    rows.set(
      cells[0]!,
      [...new Set([...tables.matchAll(/`([a-z_.]+)`/g)].map((m) => m[1]!.split('.')[0]!))].sort(),
    );
  }
  return rows;
};

describe('Member 360 rule 6: each part reads only the tables §3.2 lists for it', () => {
  test('TAB_SOURCES is exactly the A10 Tables column of §3.2, part by part', async () => {
    const plan = await planTables();
    for (const [part, row] of Object.entries(PLAN_ROWS) as [Member360Part, string][]) {
      expect({ part, tables: [...(TAB_SOURCES[part] as readonly string[])].sort() }).toEqual({
        part,
        tables: plan.get(row) ?? [],
      });
    }
  });

  test('every FROM and JOIN of every query is a table of its own part', () => {
    const queries = partQueries(MEMBER);
    for (const [part, list] of Object.entries(queries) as [Member360Part, never[]][]) {
      const allowed = new Set<string>(TAB_SOURCES[part]);
      const read = list.flatMap((query) => tablesIn(text(query)));
      expect({ part, outside: read.filter((table) => !allowed.has(table)) }).toEqual({
        part,
        outside: [],
      });
      expect(read.length).toBeGreaterThan(0);
    }
  });

  test("each section declares exactly the tables its query reads, all of its tab's", () => {
    for (const tab of MEMBER_360_TABS_03A) {
      for (const [name, spec] of Object.entries(SECTION_SPECS[tab])) {
        const read = tablesIn(text(sectionQuery(spec, MEMBER)));
        expect({ tab, name, read }).toEqual({ tab, name, read: [...spec.sources].sort() });
        for (const table of spec.sources) {
          expect({
            tab,
            name,
            table,
            listed: (TAB_SOURCES[tab] as readonly string[]).includes(table),
          }).toEqual({
            tab,
            name,
            table,
            listed: true,
          });
        }
      }
    }
  });

  test('the sections of each tab are the contract’s, and each tab has a strict schema', () => {
    for (const tab of MEMBER_360_TABS_03A) {
      expect(Object.keys(SECTION_SPECS[tab]).sort()).toEqual([...MEMBER_360_SECTIONS[tab]].sort());
      expect(MEMBER_360_TAB_SCHEMAS[tab]).toBeDefined();
    }
  });

  test('a strict schema refuses a field the tab does not declare, at every level', () => {
    const devices = {
      tab: 'devices',
      sections: {
        password: {
          items: [
            {
              set_at: '2026-12-01T00:00:00.000000Z',
              breach_checked_at: '2026-12-01T00:00:00.000000Z',
              must_change: false,
            },
          ],
          next_cursor: null,
        },
      },
    };
    const schema = MEMBER_360_TAB_SCHEMAS.devices;
    expect(schema.safeParse(devices).success).toBe(true);
    const withHash = structuredClone(devices) as {
      sections: { password: { items: Record<string, unknown>[] } };
    };
    withHash.sections.password.items[0]!.password_hash = '$argon2id$v=19$synthetic';
    expect(schema.safeParse(withHash).success).toBe(false);
    expect(schema.safeParse({ ...devices, extra: true }).success).toBe(false);
    expect(
      schema.safeParse({
        ...devices,
        sections: { ...devices.sections, billing: { items: [], next_cursor: null } },
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        ...devices,
        sections: { password: { ...devices.sections.password, total: 1 } },
      }).success,
    ).toBe(false);
    // A tab's answer is never another tab's.
    expect(MEMBER_360_TAB_SCHEMAS.media.safeParse(devices).success).toBe(false);
    expect(Member360Schema.safeParse({ header: {}, overview: {}, extra: 1 }).success).toBe(false);
  });
});

describe('Member 360 rule 5 in the SQL: what is never selected', () => {
  // Each column a Member 360 answer must never carry, as the queries would name it.
  const NEVER: [string, RegExp][] = [
    ['profiles.location', /\bp\.location\b(?!_)/],
    ['password_credentials.password_hash', /password_hash/],
    ['face_templates.vendor_template_ref_enc', /vendor_template_ref_enc/],
    ['face_templates.dedupe_fingerprint', /dedupe_fingerprint/],
    ['liveness_sessions.vendor_session_id', /vendor_session_id/],
    ['media_assets.storage_key', /storage_key/],
    ['media_assets.variants', /\bvariants\b/],
    ['devices.fingerprint_hash', /fingerprint_hash/],
    ['login_attempts.identifier_hash', /identifier_hash/],
    ['oauth_identities.provider_sub', /provider_sub/],
    ['account_lockouts.subject_hash', /subject_hash/],
    ['consent_records.text_hash', /text_hash/],
    // Only its length and its last four characters are taken (see below).
    ['a whole push token', /pt\.token\b/],
  ];

  test('no query names a column rule 5 forbids', () => {
    const all = Object.values(partQueries(MEMBER))
      .flat()
      .map((query) => text(query))
      .join('\n')
      .replace(/char_length\(pt\.token\)|right\(pt\.token, 4\)/g, '');
    for (const [label, pattern] of NEVER)
      expect({ label, found: pattern.test(all) }).toEqual({ label, found: false });
  });

  test('a sensitive option set selects no option, only that it is answered', () => {
    for (const name of ['answers', 'preference_options'] as const) {
      expect(text(SECTION_SPECS.profile[name].columns)).toContain(
        "CASE WHEN s.pii_class = 'sensitive' THEN NULL ELSE json_agg(",
      );
    }
  });

  test('personal columns are selected only under a `_` name, masked before they leave', () => {
    const PERSONAL = /\b(?:e164|email|last_ip|first_name|last_name|birth_date|user_agent)\b|host\(/;
    let personal = 0;
    for (const tab of MEMBER_360_TABS_03A) {
      for (const [name, spec] of Object.entries(SECTION_SPECS[tab])) {
        for (const selected of text(spec.columns).split(/,(?![^(]*\))/)) {
          if (!PERSONAL.test(selected)) continue;
          personal += 1;
          expect({
            tab,
            name,
            selected: selected.trim(),
            masked: / AS "?_\w+"?$/.test(selected.trim()),
          }).toEqual({
            tab,
            name,
            selected: selected.trim(),
            masked: true,
          });
          expect(typeof spec.item).toBe('function');
        }
      }
    }
    // Birth date, phone, addresses, user agents and the provider's address.
    expect(personal).toBeGreaterThanOrEqual(10);
  });
});

describe('Member 360 domain rules', () => {
  test('overviewItems: the key within its bounds, else the seeded 10', () => {
    expect(overviewItems({ value: 10, min: 1, max: 25 })).toBe(10);
    expect(overviewItems({ value: '7', min: '1', max: '25' })).toBe(7);
    expect(overviewItems({ value: 25, min: 1, max: 25 })).toBe(25);
    expect(overviewItems({ value: 26, min: 1, max: 25 })).toBe(SEEDED_OVERVIEW_ITEMS);
    expect(overviewItems({ value: 3, min: 5, max: 25 })).toBe(SEEDED_OVERVIEW_ITEMS);
    expect(overviewItems({ value: 0, min: null, max: null })).toBe(SEEDED_OVERVIEW_ITEMS);
    expect(overviewItems({ value: 2.5, min: null, max: null })).toBe(SEEDED_OVERVIEW_ITEMS);
    expect(overviewItems({ value: { n: 3 }, min: 1, max: 25 })).toBe(SEEDED_OVERVIEW_ITEMS);
    expect(overviewItems({ value: 4, min: undefined, max: undefined })).toBe(4);
    expect(overviewItems(null)).toBe(SEEDED_OVERVIEW_ITEMS);
    expect(overviewItems(undefined)).toBe(SEEDED_OVERVIEW_ITEMS);
  });

  test('headerBanners: each live kind once, most severe first, then deletion and drift', () => {
    expect(
      headerBanners({ restrictions: [], deletionScheduledFor: null, roleDrift: false }),
    ).toEqual([]);
    expect(
      headerBanners({
        restrictions: [
          { kind: 'restricted', ends_at: '2026-12-20T00:00:00.000000Z' },
          { kind: 'restricted', ends_at: '2026-12-25T00:00:00.000000Z' },
          { kind: 'suspended', ends_at: null },
          { kind: 'suspended', ends_at: '2026-12-30T00:00:00.000000Z' },
          { kind: 'banned', ends_at: null },
          { kind: 'unknown_kind', ends_at: null },
        ],
        deletionScheduledFor: '2026-12-26T00:00:00.000000Z',
        roleDrift: true,
      }),
    ).toEqual([
      { kind: 'banned', until: null },
      { kind: 'suspended', until: null },
      { kind: 'restricted', until: '2026-12-25T00:00:00.000000Z' },
      { kind: 'deletion_pending', until: '2026-12-26T00:00:00.000000Z' },
      { kind: 'role_drift', until: null },
    ]);
    expect(
      headerBanners({
        restrictions: [
          { kind: 'restricted', ends_at: '2026-12-25T00:00:00.000000Z' },
          { kind: 'restricted', ends_at: '2026-12-20T00:00:00.000000Z' },
        ],
        deletionScheduledFor: null,
        roleDrift: false,
      }),
    ).toEqual([{ kind: 'restricted', until: '2026-12-25T00:00:00.000000Z' }]);
  });

  test('every 03a tab has a plan row and a source list', () => {
    for (const tab of MEMBER_360_TABS_03A as readonly Member360Tab[]) {
      expect(PLAN_ROWS[tab]).toBeString();
      expect(TAB_SOURCES[tab].length).toBeGreaterThan(0);
    }
  });
});
