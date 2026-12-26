import { describe, expect, test } from 'bun:test';
import {
  MEMBER_360_SECTIONS,
  MEMBER_360_TAB_SCHEMAS,
  MEMBER_360_TABS,
  MEMBER_360_TIMELINE_TABLES,
  Member360Schema,
  type Member360Tab,
} from '@1minitman/contracts';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  AUDIT_TARGET_KEY_TABLES,
  AUDIT_TARGET_PARTS,
  AUDITED_TABS,
  headerBanners,
  JOIN_KEY_ONLY,
  NARROW_VIEW,
  overviewItems,
  PLAN_ROWS,
  REFERENCE_CATALOGUES,
  SEEDED_OVERVIEW_ITEMS,
  TAB_SOURCES,
  type Member360Part,
} from './domain/member-360';
import {
  columnsOf,
  FULL_VIEW,
  partQueries,
  SECTION_SPECS,
  sectionQuery,
  type SectionSpec,
} from './infrastructure/member-360-store';

// MOD-05-API-03a and 03b (TRX-218), plan §4.3 rule 6 ("each tab reads the tables listed for it
// and nothing else; contract test on the response schema") and rule 5 at the level of the SQL.
// No database: the queries are built and read as text, every `TabView` flag on unless a test
// says otherwise.
//
// Reference catalogues (TRX-218, after TRX-215's rule 6 note): any part may read a table of
// `REFERENCE_CATALOGUES` (read-only lookups, no member data: `countries` for a phone's dial
// code) on top of its §3.2 tables. The list is explicit and short; adding to it is a ruling.
//
// Join keys (TRX-218 rule 6 note): a tab may use a table of `JOIN_KEY_ONLY` (`users`) as a join
// key only, to reach its own tables (matched on id or email), never selected or returned. Where
// a section does, its select list must not name that table's alias (checked below).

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

/** The Timeline row's "Tables" cell in §3.2: no list, the union of the rows above it. */
const TABLES_ABOVE = 'the tables above';

/**
 * §3.2's A10 table: each row's label and its "Tables" cell, columns in brackets dropped. A row
 * whose cell is "the tables above" (Timeline) gets the union of every other row's tables and is
 * named in `above`: the coordinator's ruling (12 Dec 2026, TRX-218) reads it as "tables the plan
 * lists for other tabs", which takes in Audit, the row after it.
 */
const planRows = async (): Promise<{ tables: Map<string, string[]>; above: Set<string> }> => {
  const doc = await Bun.file(new URL(PLAN, ROOT).pathname).text();
  const start = doc.indexOf('**A10 · Member 360**');
  const section = doc.slice(start, doc.indexOf('**A11 ·', start));
  const rows = new Map<string, string[]>();
  const above = new Set<string>();
  for (const line of section.split('\n')) {
    if (!line.startsWith('| ') || line.startsWith('| Tab ') || line.startsWith('| ---')) continue;
    const cells = line
      .slice(1, -1)
      .split(/(?<!\\)\|/)
      .map((cell) => cell.trim());
    if (cells[2] === TABLES_ABOVE) {
      above.add(cells[0]!);
      continue;
    }
    const tables = (cells[2] ?? '').replace(/\([^)]*\)/g, '');
    rows.set(
      cells[0]!,
      [...new Set([...tables.matchAll(/`([a-z_.]+)`/g)].map((m) => m[1]!.split('.')[0]!))].sort(),
    );
  }
  for (const row of above) {
    rows.set(row, [...new Set([...rows.values()].flat())].sort());
  }
  return { tables: rows, above };
};

const REFERENCE = new Set<string>(REFERENCE_CATALOGUES);
const JOIN_KEYS = new Set<string>(JOIN_KEY_ONLY);
// P-1042 (TRX-818): the Audit tab and the timeline tie a row-id audit target back to the member
// through these tables, read as a key only (never selected); no other part may read them so.
const AUDIT_KEYS = new Set<string>(AUDIT_TARGET_KEY_TABLES);
const auditKeysOf = (part: Member360Part): readonly string[] =>
  AUDIT_TARGET_PARTS.includes(part) ? AUDIT_TARGET_KEY_TABLES : [];

describe('Member 360 rule 6: each part reads only the tables §3.2 lists for it', () => {
  test('TAB_SOURCES is exactly the A10 Tables column of §3.2, part by part', async () => {
    const { tables: plan, above } = await planRows();
    for (const [part, row] of Object.entries(PLAN_ROWS) as [Member360Part, string][]) {
      const sources = [...(TAB_SOURCES[part] as readonly string[])].sort();
      // "The tables above" (Timeline): the tables the part reads, each one another row lists.
      if (above.has(row)) {
        expect(sources.length).toBeGreaterThan(0);
        const listed = new Set(plan.get(row));
        expect({ part, unlisted: sources.filter((table) => !listed.has(table)) }).toEqual({
          part,
          unlisted: [],
        });
        continue;
      }
      expect({ part, tables: sources }).toEqual({ part, tables: plan.get(row) ?? [] });
    }
    expect([...above]).toEqual(['Timeline']);
  });

  test('the timeline reads exactly the tables its items point at', () => {
    expect([...TAB_SOURCES.timeline].sort()).toEqual([...MEMBER_360_TIMELINE_TABLES].sort());
  });

  test('the reference catalogues are the explicit short list, and no part lists one', () => {
    expect([...REFERENCE_CATALOGUES]).toEqual(['countries']);
    for (const [part, tables] of Object.entries(TAB_SOURCES)) {
      expect({ part, reference: tables.filter((table) => REFERENCE.has(table)) }).toEqual({
        part,
        reference: [],
      });
    }
    // The verification phone's dial code is the one read today.
    expect(SECTION_SPECS.verification.phones.sources).toContain('countries');
  });

  test('a join-key-only table is joined under an alias the select list never names', () => {
    let joined = 0;
    for (const tab of MEMBER_360_TABS) {
      const own = new Set<string>(TAB_SOURCES[tab]);
      for (const [name, spec] of Object.entries(SECTION_SPECS[tab]) as [string, SectionSpec][]) {
        for (const table of spec.sources.filter((t) => JOIN_KEYS.has(t) && !own.has(t))) {
          joined += 1;
          const query = text(sectionQuery(spec, MEMBER));
          const uses = [...query.matchAll(new RegExp(`\\b(?:FROM|JOIN)\\s+${table}\\b`, 'gi'))];
          const aliases = [
            ...query.matchAll(
              new RegExp(`\\b(?:FROM|JOIN)\\s+${table}\\s+(?:AS\\s+)?([a-z_][a-z0-9_]*)`, 'gi'),
            ),
          ]
            .map((m) => m[1]!)
            .filter((alias) => !/^(?:on|where|join|left|inner|using)$/i.test(alias));
          // Every use carries a real alias, so the select-list check below is reliable.
          expect({ tab, name, aliased: aliases.length }).toEqual({
            tab,
            name,
            aliased: uses.length,
          });
          const selected = [
            text(columnsOf(spec, FULL_VIEW, MEMBER)),
            ...(spec.keyset ? [text(spec.keyset.key), text(spec.keyset.id)] : []),
          ].join('\n');
          for (const alias of aliases) {
            expect({
              tab,
              name,
              alias,
              selects: new RegExp(`\\b${alias}\\.`).test(selected),
            }).toEqual({ tab, name, alias, selects: false });
          }
          expect(new RegExp(`\\b${table}\\b`).test(selected)).toBe(false);
        }
      }
    }
    // The notifications tab's suppressions reach the member's address through `users`.
    expect(joined).toBeGreaterThanOrEqual(1);
    expect([...JOIN_KEY_ONLY]).toEqual(['users']);
  });

  test('every FROM and JOIN of every query is a table of its own part or a reference catalogue', () => {
    const queries = partQueries(MEMBER);
    for (const [part, list] of Object.entries(queries) as [Member360Part, never[]][]) {
      const allowed = new Set<string>([
        ...TAB_SOURCES[part],
        ...REFERENCE_CATALOGUES,
        ...JOIN_KEY_ONLY,
        ...auditKeysOf(part),
      ]);
      const read = list.flatMap((query) => tablesIn(text(query)));
      expect({ part, outside: read.filter((table) => !allowed.has(table)) }).toEqual({
        part,
        outside: [],
      });
      expect(read.length).toBeGreaterThan(0);
    }
  });

  test("each section declares exactly the tables its query reads, all of its tab's", () => {
    for (const tab of MEMBER_360_TABS) {
      for (const [name, spec] of Object.entries(SECTION_SPECS[tab])) {
        const read = tablesIn(text(sectionQuery(spec, MEMBER)));
        expect({ tab, name, read }).toEqual({ tab, name, read: [...spec.sources].sort() });
        for (const table of spec.sources) {
          expect({
            tab,
            name,
            table,
            listed:
              (TAB_SOURCES[tab] as readonly string[]).includes(table) ||
              REFERENCE.has(table) ||
              JOIN_KEYS.has(table) ||
              auditKeysOf(tab).includes(table),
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
    for (const tab of MEMBER_360_TABS) {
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
    // MOD-05-API-03b.
    ['messages (chat, intro and DM text)', /\bmessages\b/],
    ['conversations.last_message_preview', /last_message_preview/],
    ['dm_requests.note (Direct Spec note)', /\bdm\.note\b/],
    ['safety_checkins.last_coarse_location', /last_coarse_location/],
    ['trusted_contacts name, phone or relationship', /\btc\.(?!user_id|removed_at)\w+/],
    ['reports.details', /\brp\.details\b/],
    ['appeals.text', /\bap\.text\b/],
    ['safety_escalations.notes', /\bse\.notes\b/],
    ['transactions.card_brand / card_last4', /card_(?:brand|last4)/],
    ['trials.identity_key_hash', /identity_key_hash/],
    ['a whole provider customer id', /bcu\.provider_customer_id\b(?!\))/],
    [
      'notifications.params or the recipient',
      /\bnt\.(?:params|recipient_\w+|error|provider_msg_id)\b/,
    ],
    ['inbox_items.params', /\bib\.params\b/],
    ['subscription_events.details', /\bse\.details\b/],
    ['calls.daily_room_name', /daily_room_name/],
    ['groups.location or description', /\bg\.(?:location|description)\b/],
    ['meetups title or notes', /\bmu\.(?:title|cost_note|cancel_note)\b/],
    ['help_article_votes.anon_device_hash', /anon_device_hash/],
    ['disputes evidence', /evidence_sections|evidence_pdf/],
  ];

  test('no query names a column rule 5 forbids', () => {
    const all = Object.values(partQueries(MEMBER))
      .flat()
      .map((query) => text(query))
      .join('\n')
      .replace(/char_length\(pt\.token\)|right\(pt\.token, 4\)/g, '')
      .replace(
        /char_length\(bcu\.provider_customer_id\)|right\(bcu\.provider_customer_id, 4\)/g,
        '',
      )
      // GAP-MOD05-14 (P-0674): `variants` only into the signer, under a `_` name that never
      // leaves: the two section columns and the header's `_main_photo` object (exactly these
      // three forms; the integration test proves no key reaches an answer).
      .replace(/\ba\.variants AS _variants\b|\bma\.variants AS _voice_variants\b/g, '')
      .replace(/'variants', a\.variants\)/g, '');
    for (const [label, pattern] of NEVER)
      expect({ label, found: pattern.test(all) }).toEqual({ label, found: false });
  });

  test('a sensitive option set selects no option, only that it is answered', () => {
    for (const name of ['answers', 'preference_options'] as const) {
      expect(text(columnsOf(SECTION_SPECS.profile[name], FULL_VIEW, MEMBER))).toContain(
        "CASE WHEN s.pii_class = 'sensitive' THEN NULL ELSE json_agg(",
      );
    }
  });

  test('personal columns are selected only under a `_` name, masked before they leave', () => {
    const PERSONAL = /\b(?:e164|email|last_ip|first_name|last_name|birth_date|user_agent)\b|host\(/;
    let personal = 0;
    for (const tab of MEMBER_360_TABS) {
      for (const [name, spec] of Object.entries(SECTION_SPECS[tab]) as [string, SectionSpec][]) {
        for (const selected of text(columnsOf(spec, FULL_VIEW, MEMBER)).split(/,(?![^(]*\))/)) {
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

describe('Member 360 views: what a permission beside the tab’s own adds (MOD-05-API-03b)', () => {
  const sql = (tab: Member360Tab, name: string, view = NARROW_VIEW) =>
    text(
      sectionQuery(
        (SECTION_SPECS[tab] as Record<string, SectionSpec>)[name]!,
        MEMBER,
        undefined,
        view,
      ),
    );

  test('without cases.read the blocks section reads nothing and identity links select no other account', () => {
    expect(SECTION_SPECS.safety.blocks.requires).toBe('casesRead');
    expect(sql('safety', 'identity_links')).toContain('NULL::text AS other_user_id');
    expect(sql('safety', 'identity_links', FULL_VIEW)).toContain('linked_user_id ELSE il.user_id');
  });

  test('without privacy.requests a data request selects its state and dates only', () => {
    for (const name of ['exports', 'deletions', 'privacy_requests']) {
      const narrow = sql('data-requests', name);
      expect(narrow).not.toContain('json_build_object');
      expect(narrow).not.toMatch(/\b(?:notes|reason_note|contact_email\b(?!"))/);
      expect(sql('data-requests', name, FULL_VIEW)).toContain('json_build_object');
    }
  });

  test('the timeline carries billing items only with billing.read and admin actions only with audit.read', () => {
    const narrow = sql('timeline', 'items');
    expect(narrow).not.toContain('FROM subscriptions');
    expect(narrow).not.toContain('FROM admin_audit_log');
    const full = sql('timeline', 'items', FULL_VIEW);
    expect(full).toContain('FROM subscriptions');
    expect(full).toContain('FROM admin_audit_log');
  });

  test('billing and safety are audited tabs, as devices is (§4.1); media and data requests too (P-1042)', () => {
    expect([...AUDITED_TABS].sort()).toEqual([
      'billing',
      'data-requests',
      'devices',
      'media',
      'safety',
    ]);
  });

  test('P-1042: the audit key tables are read in a subquery under an alias no select list names', () => {
    let keyed = 0;
    for (const part of AUDIT_TARGET_PARTS) {
      const tab = part as Member360Tab;
      for (const [name, spec] of Object.entries(SECTION_SPECS[tab]) as [string, SectionSpec][]) {
        const query = text(sectionQuery(spec, MEMBER));
        const selected = [
          text(columnsOf(spec, FULL_VIEW, MEMBER)),
          ...(spec.keyset ? [text(spec.keyset.key), text(spec.keyset.id)] : []),
        ].join('\n');
        for (const table of AUDIT_TARGET_KEY_TABLES) {
          // The key read: `FROM <table> <alias>` inside `target_id IN (SELECT <alias>.id::text …)`.
          const aliases = [...query.matchAll(/\b(?:FROM|JOIN)\s+([a-z_]+)\s+(k[a-z]{2})\b/g)]
            .filter((m) => m[1] === table)
            .map((m) => m[2]!);
          if (aliases.length === 0) continue;
          keyed += 1;
          for (const alias of aliases) {
            const named = selected.split(/[^a-z0-9_]+/).includes(alias);
            expect({ part, name, table, alias, named }).toEqual({
              part,
              name,
              table,
              alias,
              named: false,
            });
          }
        }
        // Positive control: the audit-row match ties every row-id kind back (P-1042).
        for (const table of AUDIT_TARGET_KEY_TABLES) {
          expect({ part, name, table, read: spec.sources.includes(table) }).toEqual({
            part,
            name,
            table,
            read: true,
          });
        }
      }
    }
    expect(keyed).toBeGreaterThanOrEqual(AUDIT_TARGET_KEY_TABLES.length * 2);
    // No other part reads a key table it does not list itself.
    for (const [part, list] of Object.entries(partQueries(MEMBER)) as [Member360Part, never[]][]) {
      if (AUDIT_TARGET_PARTS.includes(part)) continue;
      const read = list.flatMap((query) => tablesIn(text(query)));
      const own = new Set<string>(TAB_SOURCES[part]);
      expect({ part, keys: read.filter((t) => AUDIT_KEYS.has(t) && !own.has(t)) }).toEqual({
        part,
        keys: [],
      });
    }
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

  test('every tab has a plan row and a source list', () => {
    for (const tab of MEMBER_360_TABS as readonly Member360Tab[]) {
      expect(PLAN_ROWS[tab]).toBeString();
      expect(TAB_SOURCES[tab].length).toBeGreaterThan(0);
    }
  });
});
