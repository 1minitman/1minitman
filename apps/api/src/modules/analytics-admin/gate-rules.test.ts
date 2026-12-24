import { describe, expect, test } from 'bun:test';
/**
 * MOD-18 API gate, rules 1–28 (plan §4.3, exit gate "each have a passing test that names the
 * rule"; P-0975, TRX-750): each rule names the tests that prove it, as `path › title` from the
 * repository root. A title must be a plain `test(` in that file, not skipped, `.todo`, `.if` or
 * `.each`. Database tests run against PostgreSQL 16 in CI.
 *
 * - `proof`: the tests on this branch.
 * - `pending`: a part of the rule whose proof waits on a named task (none: coordinator, 24 Dec
 *   2026; the MRR tiles, GAP-MOD10-114, are no §4.3 rule).
 * - `note`: what a row does not cover, and where that is recorded.
 */
interface Row {
  proof: string[];
  pending?: string;
  note?: string;
}

const ING = 'apps/api/src/modules/analytics/application/ingest.test.ts';
const EVI = 'apps/api/src/modules/analytics/analytics.integration.test.ts';
const EVT = 'apps/api/src/modules/analytics/domain/events.test.ts';
const RTE = 'apps/api/src/modules/analytics/http/routes.test.ts';
const RDS = 'apps/api/src/modules/analytics/infrastructure/redis-seen-events.test.ts';
const DBA = 'packages/db/src/analytics.test.ts';
const DBR = 'packages/db/src/analytics-reads.test.ts';
const DBD = 'packages/db/src/analytics-domain.test.ts';
const R18 = 'packages/db/src/roles-mod18.test.ts';
const C275 = 'packages/db/src/change-set-0275.test.ts';
const ERA = 'apps/worker/src/jobs/erasure-run.integration.test.ts';
const A34 = 'apps/api/src/modules/analytics-admin/analytics.integration.test.ts';
const A34R = 'apps/api/src/modules/analytics-admin/analytics-routes.test.ts';
const OVI = 'apps/api/src/modules/analytics-admin/overview.integration.test.ts';
const OVR = 'apps/api/src/modules/analytics-admin/overview-routes.test.ts';
const DEF = 'apps/api/src/modules/analytics-admin/domain/definitions.test.ts';
const MET = 'packages/contracts/src/analytics/metrics.test.ts';
const OVC = 'packages/contracts/src/schemas/admin-overview.test.ts';
const REP = 'apps/api/src/modules/analytics-reports/reports.integration.test.ts';
const SCH = 'apps/worker/src/jobs/exports-scheduled.integration.test.ts';
const AFI = 'apps/worker/src/exports/analytics-file.integration.test.ts';
const AFU = 'apps/worker/src/exports/analytics-file.test.ts';
const RES = 'apps/api/src/modules/research/research.integration.test.ts';
const SUSV = 'apps/api/src/modules/research/sus-vector.integration.test.ts';
const SUSC = 'packages/contracts/src/research/sus.test.ts';
const RFU = 'apps/worker/src/exports/research-file.test.ts';
const RFI = 'apps/worker/src/exports/research-file.integration.test.ts';

const SESSIONS = `${RES} › sessions: one per participant per study (rule 28); ten SUS answers 1–5 or none (rule 21); completion needs every task (rule 22) and is final`;
const SCORECARD = `${RES} › the scorecard: completed sessions only; all-best SUS is 100 and all-worst 0; success leaves out critical errors (rule 24); per-task median time; the pass bar both ways (rule 25)`;

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      `${ING} › no consent writes nothing and drops every event (rule 1)`,
      `${EVI} › consent: none, granted, then withdrawn (rule 1)`,
      `${DBA} › consent: only a current analytics grant counts; a later withdrawal ends it`,
    ],
  },
  2: {
    proof: [
      `${ING} › rule 2: a withdrawal counts from the next request; nothing caches the consent`,
      `${EVI} › consent: none, granted, then withdrawn (rule 1)`,
    ],
  },
  3: {
    proof: [
      `${RTE} › no member token is 401: no anonymous batches (rule 3)`,
      `${RTE} › rule 3: a batch with no Authorization header at all is 401, and nothing is ingested`,
    ],
    note: 'Anonymous (P) batches stay refused until GAP-MOD18-01 is decided.',
  },
  4: {
    proof: [
      `${DBA} › rule 4: the database refuses an event name outside ^[a-z0-9_.]{2,80}$`,
      `${EVT} › rule 4: a registered member-app event is kept with its screen code from the catalogue`,
      `${EVT} › an unknown name is dropped, never refused`,
    ],
  },
  5: {
    proof: [
      `${ING} › rule 5: an unknown name is dropped, the request succeeds, and the drop is counted in the log line`,
      `${EVT} › drop counts per reason`,
    ],
    note: 'The "deprecated and expired" half has nothing to prove yet: no catalogue entry is deprecated and no expiry exists (GAP-MOD18-16, coordinator, 24 Dec 2026).',
  },
  6: {
    proof: [
      `${EVT} › unknown property keys are removed (rule 6)`,
      `${EVT} › a property that breaks its schema drops the event (rule 6)`,
    ],
  },
  7: {
    proof: [
      `${EVI} › the context comes from the session device and the member (rule 7)`,
      `${ING} › rule 7: who, where and on what the client says is ignored; the server’s context is written`,
      `${EVT} › a future time or one older than 13 months becomes the request time`,
    ],
  },
  8: {
    proof: [
      `${EVT} › an id twice in one batch is stored once`,
      `${ING} › a retried batch is written once (rule 8)`,
      `${RDS} › each id is SET NX with a 24-hour expiry under evt:seen:{member}:{id}`,
      `${RDS} › fails closed: an error or a timeout is 503`,
      `${ING} › Redis down: 503 and nothing written (TRX-173)`,
    ],
  },
  9: {
    proof: [
      `${EVI} › rule 9: the event store can only read and insert`,
      `${EVI} › no module code updates analytics_events, and only the erasure port deletes`,
      `${R18} › analytics_events: the member API inserts, reads back only id, and neither updates nor deletes`,
    ],
  },
  10: {
    proof: [
      `${EVI} › insert writes the server fields; erasure deletes only that member (rule 10)`,
      `${ERA} › MOD-18 rule 10: the erased member’s analytics events are deleted; another member’s stay`,
    ],
    note: "erasure.run deletes the rows through MOD-16's manifest, not by calling AnalyticsErasure.eraseMember; the rule is the deletion, not the call path (coordinator, 24 Dec 2026).",
  },
  11: {
    proof: [
      `${A34} › rules 11 and 12 on every answer: no member count of 1–9 shown, no id`,
      `${REP} › reports: the tab’s filters only (rule 11: a member id or another field refused); shared with a role; a duplicate name 409; owner-only edits; an open sets last_opened_at; audited`,
      `${OVI} › rule 11: no answer carries an id: no UUID anywhere in any 200 response`,
    ],
  },
  12: {
    proof: [
      `${A34} › rules 11 and 12 on every answer: no member count of 1–9 shown, no id`,
      `${A34} › markets: two countries; XD suppressed and the totals that would reveal it withheld`,
      `${OVI} › XA (country grant): the by-country view’s answers; members 1–9 suppressed (rule 12)`,
      `${OVR} › rule 12: a member figure 1–9 leaves suppressed; zero and 10 show; events always show`,
      `${AFI} › read with the requester’s scopes (rule 13); a count under 10 is <10, never the figure (rule 12)`,
      `${AFU} › a member cell under 10 writes <10 and no figure; a rate over them too; a withheld total is an empty cell`,
      `${DBD} › funnel by sign-up path: segment cells, and totals withheld where they would reveal one`,
    ],
  },
  13: {
    proof: [
      `${OVR} › an admin holding a permission in no scope sees no tile (rule 13)`,
      `${OVI} › queue tiles: each only under its own permission, counted by its store; SLA is global only`,
      `${A34} › scope: a city grant reads its city; a queue grant reads nothing`,
      `${AFI} › read with the requester’s scopes (rule 13); a count under 10 is <10, never the figure (rule 12)`,
      `${SCH} › a country creator’s Markets file goes to each recipient covering it, as their own export; the rest are counted`,
    ],
  },
  14: {
    proof: [
      `${DBR} › rule 14: mau: distinct members over the 30 days ending the day, edges exact, not a sum of days`,
      `${OVI} › XB: a figure of 10 or more shows (DAU 11 on dayA, MAU 12)`,
    ],
  },
  15: {
    proof: [
      `${OVI} › a country outside the admin’s scope is 404; a range over 90 days is 422 (rule 15)`,
      `${OVC} › a range of real days, at most 90, the interval day by default`,
      `${A34R} › rule 15: longer than 90 days, backwards, or not a real date is 422 validation`,
    ],
  },
  16: {
    proof: [
      `${OVI} › rule 16: a global admin, all markets by week: every growth and revenue tile, with series and as_of`,
      `${C275} › each refresh is recorded; a refused name records nothing`,
    ],
  },
  17: {
    proof: [
      `${OVI} › every tile and chart names a registered definition (rule 17)`,
      `${OVC} › a tile names a registered metric`,
      `${MET} › only a registered id passes (rule 17)`,
      `${DEF} › isMetricId tells a registered id from any other (rule 17)`,
    ],
  },
  18: {
    proof: [
      `${REP} › schedules: active admin recipients only (rule 18); weekly needs a weekday and monthly a day (rule 19); next_run_at in the schedule’s time zone; edited, paused and deleted, audited`,
      `${REP} › rules 18 and 19: a suspended admin is not a recipient; a month day outside 1–28 is refused`,
      `${SCH} › a country creator’s Markets file goes to each recipient covering it, as their own export; the rest are counted`,
    ],
  },
  19: {
    proof: [
      `${REP} › schedules: active admin recipients only (rule 18); weekly needs a weekday and monthly a day (rule 19); next_run_at in the schedule’s time zone; edited, paused and deleted, audited`,
      `${REP} › rules 18 and 19: a suspended admin is not a recipient; a month day outside 1–28 is refused`,
      `${REP} › next_run_at, rule 19, against the zone’s own clock: daily earlier today runs tomorrow; weekly on today’s weekday runs today when later and in 7 days when earlier`,
    ],
  },
  20: {
    proof: [`${REP} › deleting a report deletes its schedules and audits each with it (rule 20)`],
  },
  21: { proof: [SESSIONS] },
  22: { proof: [SESSIONS] },
  23: {
    proof: [
      `${SUSV} › rule 23: the generated column gives the shared vector’s scores`,
      `${SUSV} › rule 23: the score cannot be written; only the answers are`,
      `${SUSC} › rule 23: the shared vector, scored by the preview formula`,
      SCORECARD,
    ],
    note: 'The client preview (A35, MOD-18-ADM-03) uses susScore from the contracts package; the shared vector is checked against it and against the generated column.',
  },
  24: {
    proof: [
      SCORECARD,
      `${DBR} › usability.sus, usability.trust, usability.task_success, usability.per_task: the scorecard against its targets`,
    ],
  },
  25: {
    proof: [
      SCORECARD,
      `${RES} › rule 25: the pass bar fails only on a finding raised by 3 or more and not fixed, and passes again once it is fixed`,
    ],
  },
  26: {
    proof: [
      `${RES} › findings: added and edited; risk accepted only on a wont_fix finding (rule 26), cleared when it leaves wont_fix; audited`,
    ],
  },
  27: {
    proof: [
      `${RES} › participants: pseudonyms only (rule 27), one per study, edited and audited`,
      `${RFU} › the columns hold no member, name, contact, free text or incentive (rule 27)`,
      `${RFI} › one row per session and task, drafts marked, pseudonyms only, text cells guarded`,
    ],
  },
  28: { proof: [SESSIONS] },
};

/** What waits, and on which task: the gate is claimed when this is empty. */
const PENDING: Record<number, string> = {};

const ROOT = new URL('../../../../../', import.meta.url);

/** The titles of a file's plain `test(...)` calls (as in MOD-08's and MOD-12's gate rules). */
const testTitles = async (path: string): Promise<Set<string>> => {
  const source = Bun.file(new URL(path, ROOT).pathname);
  if (!(await source.exists())) return new Set();
  const titles = new Set<string>();
  for (const m of (await source.text()).matchAll(
    /(?<![.\w])test\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*,/g,
  )) {
    titles.add(m[2]!.replace(/\\(.)/g, '$1'));
  }
  return titles;
};

/** Whether a title names `rule`: "rule 9", "rules 2 and 13", "rules 10–11", "rules 9, 10, 13". */
const namesRule = (title: string, rule: number): boolean => {
  for (const m of title.matchAll(/\brules? ([0-9][0-9–, and]*)/g)) {
    for (const part of m[1]!.split(/,|\band\b/)) {
      const [from, to] = part.trim().split('–').map(Number);
      if (from === undefined || Number.isNaN(from)) continue;
      if (rule >= from && rule <= (to ?? from)) return true;
    }
  }
  return false;
};

describe("MOD-18's API gate: rules 1–28", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 28 }, (_, i) => i + 1),
    );
  });

  test('every rule has proofs; only the parts named in PENDING wait, each on its task', () => {
    expect(
      Object.entries(GATE_RULES)
        .filter(([, row]) => row.proof.length === 0)
        .map(([rule]) => Number(rule)),
    ).toEqual([]);
    const waiting = Object.fromEntries(
      Object.entries(GATE_RULES)
        .filter(([, row]) => row.pending !== undefined)
        .map(([rule, row]) => [rule, row.pending!.slice(0, 6)]),
    );
    expect(waiting).toEqual(
      Object.fromEntries(Object.entries(PENDING).map(([rule, task]) => [rule, task])),
    );
  });

  test('each proof is a plain, non-skipped test in the named file, and names its rule', async () => {
    const problems: string[] = [];
    for (const [rule, row] of Object.entries(GATE_RULES)) {
      for (const proof of row.proof) {
        const [path, title] = proof.split(' › ');
        if (!path || !title || !(await testTitles(path)).has(title)) {
          problems.push(`rule ${rule}: ${proof}`);
        }
      }
      // The exit gate: "a passing test that names the rule".
      if (!row.proof.some((proof) => namesRule(proof.split(' › ')[1] ?? '', Number(rule)))) {
        problems.push(`rule ${rule}: no proof's title names it`);
      }
    }
    expect(problems).toEqual([]);
  });
});
