import { describe, expect, test } from 'bun:test';
import { PgDialect } from 'drizzle-orm/pg-core';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  duplicateRefusal,
  idleMinutes,
  isOpenReport,
  reportScopeSql,
  reportVisible,
  snapshotCall,
  snapshotMessages,
  snapshotProfile,
} from './index';

// A14 reports without a database (MOD-09-API-07, P-0491; rules 15–17; TRX-283).

const ME = '00000000-0000-7000-8000-000000000001';
const OTHER = '00000000-0000-7000-8000-000000000002';
const target = (over: Partial<Parameters<typeof reportVisible>[1]> = {}) => ({
  country: 'NG',
  caseStatus: 'queued',
  claimedBy: null,
  ...over,
});

describe('rule 15: who sees a report', () => {
  test('global sees every report; a country scope only its country', () => {
    expect(reportVisible([{ kind: 'global', value: null }], target({ claimedBy: OTHER }), ME)).toBe(
      true,
    );
    const ng = [{ kind: 'country' as const, value: 'NG' }];
    expect(reportVisible(ng, target(), ME)).toBe(true);
    expect(reportVisible(ng, target({ country: 'GH' }), ME)).toBe(false);
  });

  test('the report queue sees unclaimed cases and its own claims; no case reads as queued', () => {
    const queue = [{ kind: 'queue' as const, value: 'report' }];
    expect(reportVisible(queue, target(), ME)).toBe(true);
    expect(reportVisible(queue, target({ claimedBy: ME, caseStatus: 'claimed' }), ME)).toBe(true);
    expect(reportVisible(queue, target({ claimedBy: OTHER, caseStatus: 'claimed' }), ME)).toBe(
      false,
    );
    expect(reportVisible(queue, target({ caseStatus: null }), ME)).toBe(true);
    expect(reportVisible([{ kind: 'queue', value: 'media_review' }], target(), ME)).toBe(false);
    expect(reportVisible([{ kind: 'city', value: 'Lagos' }], target(), ME)).toBe(false);
  });

  test('the list scope matches: global is true, no usable scope is false, scopes are ORed', () => {
    const dialect = new PgDialect();
    const render = (scopes: Parameters<typeof reportScopeSql>[0]) =>
      dialect.sqlToQuery(reportScopeSql(scopes, ME)).sql;
    expect(render([{ kind: 'global', value: null }])).toContain('true');
    expect(render([])).toContain('false');
    expect(render([{ kind: 'city', value: 'Lagos' }])).toContain('false');
    expect(render([{ kind: 'queue', value: 'media_review' }])).toContain('false');
    const both = render([
      { kind: 'country', value: 'NG' },
      { kind: 'own', value: null },
      { kind: 'queue', value: 'report' },
    ]);
    expect(both).toContain(' OR ');
  });
});

describe('report states', () => {
  test('open, triaged and in review are open; resolved and duplicate are not', () => {
    for (const status of ['open', 'triaged', 'in_review']) expect(isOpenReport(status)).toBe(true);
    for (const status of ['actioned', 'dismissed', 'duplicate']) {
      expect(isOpenReport(status)).toBe(false);
    }
  });

  test('a duplicate link never forms a cycle or a chain', () => {
    const base = {
      reportId: ME,
      primaryId: OTHER,
      reportStatus: 'open',
      primaryStatus: 'triaged',
      reportHasDuplicates: false,
    };
    expect(duplicateRefusal(base)).toBeNull();
    expect(duplicateRefusal({ ...base, primaryId: ME })).toBe('self');
    expect(duplicateRefusal({ ...base, reportStatus: 'duplicate' })).toBe('report_not_open');
    expect(duplicateRefusal({ ...base, primaryStatus: 'duplicate' })).toBe('primary_not_open');
    expect(duplicateRefusal({ ...base, primaryStatus: 'dismissed' })).toBe('primary_not_open');
    expect(duplicateRefusal({ ...base, reportHasDuplicates: true })).toBe('report_has_duplicates');
  });
});

describe('rule 16: frozen evidence as an admin reads it', () => {
  test('P-0486 message snapshots: from becomes a role, null or unknown is other; no time is left out', () => {
    expect(
      snapshotMessages([
        {
          id: 'a',
          from: 'reporter',
          kind: 'text',
          body: 'hello',
          created_at: '2026-12-01T10:00:00.588734+00:00',
        },
        {
          id: 'b',
          from: 'reported',
          kind: 'image',
          body: null,
          created_at: '2026-12-01T10:01:00+00:00',
        },
        {
          id: 'c',
          from: null,
          kind: 'system',
          body: 'joined',
          created_at: '2026-12-01T10:02:00+00:00',
        },
        { id: 'd', from: 'someone', body: 'x', created_at: '2026-12-01T10:03:00+00:00' },
        { id: 'e', from: 'reporter', body: 'no time' },
        { id: 'f', from: 'reporter', body: 'bad time', created_at: 'yesterday' },
        null,
        'x',
      ]),
    ).toEqual([
      {
        sender: 'reporter',
        kind: 'text',
        text: 'hello',
        sent_at: '2026-12-01T10:00:00.588Z',
        safety_flags: [],
      },
      {
        sender: 'reported_member',
        kind: 'image',
        text: null,
        sent_at: '2026-12-01T10:01:00.000Z',
        safety_flags: [],
      },
      {
        sender: 'other',
        kind: 'system',
        text: 'joined',
        sent_at: '2026-12-01T10:02:00.000Z',
        safety_flags: [],
      },
      {
        sender: 'other',
        kind: 'text',
        text: 'x',
        sent_at: '2026-12-01T10:03:00.000Z',
        safety_flags: [],
      },
    ]);
  });

  test('anything but an array of messages reads as none; [] is no messages', () => {
    expect(snapshotMessages(null)).toEqual([]);
    expect(snapshotMessages([])).toEqual([]);
    expect(snapshotMessages({ messages: [] })).toEqual([]);
    expect(snapshotMessages('x')).toEqual([]);
  });

  test('a call is its start, duration and whether it was answered and ended; no start is none', () => {
    expect(
      snapshotCall({
        started_at: '2026-12-01T11:00:00+00:00',
        answered_at: '2026-12-01T11:00:05+00:00',
        ended_at: '2026-12-01T11:00:47+00:00',
        duration_s: 42,
      }),
    ).toEqual({
      started_at: '2026-12-01T11:00:00.000Z',
      duration_seconds: 42,
      answered: true,
      ended: true,
    });
    // Rang and was not picked up: not a 0-second call.
    expect(
      snapshotCall({
        started_at: '2026-12-01T11:00:00+00:00',
        answered_at: null,
        ended_at: '2026-12-01T11:00:30+00:00',
        duration_s: null,
      }),
    ).toEqual({
      started_at: '2026-12-01T11:00:00.000Z',
      duration_seconds: 0,
      answered: false,
      ended: true,
    });
    // Answered, no end recorded.
    expect(
      snapshotCall({
        started_at: '2026-12-01T11:00:00Z',
        answered_at: '2026-12-01T11:00:02Z',
        ended_at: null,
        duration_s: null,
      }),
    ).toEqual({
      started_at: '2026-12-01T11:00:00.000Z',
      duration_seconds: 0,
      answered: true,
      ended: false,
    });
    expect(snapshotCall({ started_at: '2026-12-01T11:00:00Z', duration_s: -1 })).toBeNull();
    expect(snapshotCall({ started_at: '2026-12-01T11:00:00Z', duration_s: 1.5 })).toBeNull();
    expect(snapshotCall({ duration_s: 4 })).toBeNull();
    expect(snapshotCall([])).toBeNull();
    expect(snapshotCall(null)).toBeNull();
  });

  test('a profile snapshot is an object as frozen, else none', () => {
    expect(snapshotProfile({ nickname: 'Ada' })).toEqual({ nickname: 'Ada' });
    expect(snapshotProfile([1])).toBeNull();
    expect(snapshotProfile('x')).toBeNull();
  });

  test('P-1043: a profile snapshot keeps only the allow-listed fields; unknown and contact keys are dropped', () => {
    // P-1043 (TRX-819): synthetic values only.
    const photo = '0193f1a2-0000-7000-8000-0000000000e1';
    expect(
      snapshotProfile({
        nickname: 'Ada',
        age: 29,
        gender: 'woman',
        interested_in: 'men',
        intention: 'long_term',
        bio: 'Hello',
        job_title: 'Engineer',
        city_name: 'Lagos',
        country: 'NG',
        status_note: null,
        height_cm: 170,
        prompts: [
          { prompt_key: 'prompt.weekend', answer: 'Reading', email: 'ada@example.test' },
          'not a prompt',
        ],
        photos: [photo, { media_id: photo, storage_key: 'u/x/y', url: 'https://x.test' }, 'u/x/y'],
        email: 'ada@example.test',
        phone: '+2340000000000',
        phone_e164: '+2340000000000',
        birth_date: '1997-01-01',
        location: { lat: 6.5, lng: 3.4 },
        latitude: 6.5,
        longitude: 3.4,
        employer: 'Acme',
        first_name: 'Adaeze',
        last_name: 'Member',
        something_new: 'x',
      }),
    ).toEqual({
      nickname: 'Ada',
      gender: 'woman',
      interested_in: 'men',
      intention: 'long_term',
      bio: 'Hello',
      job_title: 'Engineer',
      city_name: 'Lagos',
      country: 'NG',
      status_note: null,
      age: 29,
      height_cm: 170,
      prompts: [{ prompt_key: 'prompt.weekend', answer: 'Reading' }],
      photos: [photo, photo],
    });
    // A kept key with a value of the wrong shape is dropped too.
    expect(snapshotProfile({ nickname: { first: 'x' }, age: 29.5, bio: 3 })).toEqual({});
    expect(snapshotProfile({ email: 'ada@example.test' })).toEqual({});
  });

  test('the viewer closes after evidence.viewer_idle_minutes, 1 to 120, else the seed 10', () => {
    expect(idleMinutes(12)).toBe(12);
    for (const value of [0, 121, 2.5, '10', null]) expect(idleMinutes(value)).toBe(10);
  });

  test('evidence isolation, every MOD-09 admin module: none reads a message body; the risk view counts warned messages only', () => {
    // Plan §10: no admin route returns live message content. The admin login cannot select
    // `messages.body` at all (packages/db mod09-gate.test.ts); this scan covers the modules' SQL.
    // One read of `messages` is allowed: A17's risk view counts warned messages by country and day.
    const read = /\b(FROM|JOIN)\s+(public\.)?messages\b/i;
    const body = /\b(m|messages)\.body\b/;
    const allowed = new Set(['safety-risk/infrastructure/risk-store.ts']);
    const modules = [
      'safety',
      'safety-age-check',
      'safety-appeals',
      'safety-blocks',
      'safety-cases',
      'safety-catalogue',
      'safety-ladder',
      'safety-reports',
      'safety-risk',
      'safety-rules',
      'member-administration',
    ];
    const offenders: string[] = [];
    for (const module of modules) {
      const root = new URL(`../${module}`, import.meta.url).pathname;
      for (const entry of readdirSync(root, { recursive: true })) {
        const file = `${module}/${String(entry)}`;
        if (!file.endsWith('.ts') || file.includes('.test.')) continue;
        const source = readFileSync(join(root, String(entry)), 'utf8');
        if (body.test(source)) offenders.push(`${file} (body)`);
        else if (read.test(source) && !allowed.has(file)) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });

  test('evidence isolation: no admin module reads the live messages table', () => {
    // Rule 16 and the exit gate: evidence comes from report_evidence only. Every admin-facing
    // safety module's SQL is scanned for a read of `messages` (as a table, not a word in text).
    const read = /\b(FROM|JOIN)\s+(public\.)?messages\b/i;
    const roots = ['.', '../safety-cases'].map((dir) => new URL(dir, import.meta.url).pathname);
    const offenders: string[] = [];
    for (const root of roots) {
      for (const entry of readdirSync(root, { recursive: true })) {
        const file = String(entry);
        if (!file.endsWith('.ts') || file.includes('.test.')) continue;
        if (read.test(readFileSync(join(root, file), 'utf8'))) offenders.push(file);
      }
    }
    expect(offenders).toEqual([]);
  });
});
