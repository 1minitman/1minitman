import { describe, expect, test } from 'bun:test';
/**
 * MOD-09 API gate, rules 1–33 (plan §4.3, §8.2, §10; P-0637, TRX-421): each rule names the tests
 * that prove it, as `path › title` from the repository root. A title must be a plain `test(` in
 * that file, not skipped, `.todo`, `.if` or `.each`. Database and Redis tests run against
 * PostgreSQL 16 and Redis in CI.
 *
 * - `proof`: the tests on this branch.
 * - `pending`: a rule whose proof waits on a named pull request (none since #709, P-0680).
 * - `note`: what a row does not cover, and where that is recorded.
 *
 * The API gate's other items (plan §8.2) are `GATE_ITEMS`, checked the same way: contracts on both
 * surfaces; permission, scope, step-up and approval for every admin route; evidence isolation;
 * seeds against a migrated database.
 */
interface Row {
  proof: string[];
  pending?: string;
  note?: string;
}
const AGE = 'apps/api/src/modules/safety-cases/age-check.integration.test.ts';
const AUTO = 'apps/worker/src/jobs/abuse-auto-restrict.integration.test.ts';
const AGX = 'apps/worker/src/jobs/age-check-expiry.integration.test.ts';
const API = 'apps/api/src/modules/safety-appeals/safety-appeals.integration.test.ts';
const AR = 'apps/api/src/modules/safety/abuse-rules.test.ts';
const ARI = 'apps/api/src/modules/safety/abuse-rules.integration.test.ts';
const BAN = 'apps/api/src/modules/safety-cases/ban-approvals.integration.test.ts';
const BI = 'apps/api/src/modules/safety-blocks/blocks.integration.test.ts';
const CI = 'apps/api/src/modules/safety-cases/safety-cases.integration.test.ts';
const CS = 'packages/contracts/src/schemas/admin-safety.test.ts';
const D100 = 'packages/db/src/change-set-0100.test.ts';
const D105 = 'packages/db/src/change-set-0105.test.ts';
const D97 = 'packages/db/src/change-set-0097.test.ts';
const D98 = 'packages/db/src/change-set-0098.test.ts';
const FIN = 'apps/worker/src/jobs/blocks-finalize.integration.test.ts';
const G = 'packages/db/src/mod09-gate.test.ts';
const GR = 'apps/api/src/modules/safety-cases/gate-routes.integration.test.ts';
const LAD = 'packages/contracts/src/schemas/sanctions-ladder.test.ts';
const LED = 'packages/db/src/moderation-actions-ledger.test.ts';
const LI = 'apps/api/src/modules/safety-ladder/safety-ladder.integration.test.ts';
const M05 = 'packages/db/src/schema/mod05-models.test.ts';
const MAC = 'apps/api/src/modules/safety-age-check/member-age-check.integration.test.ts';
const MS = 'packages/contracts/src/schemas/safety.test.ts';
const PAT = 'packages/contracts/src/abuse-rules/pattern.test.ts';
const RC = 'packages/db/src/review-claims.test.ts';
const RET = 'apps/worker/src/retention/report-evidence.integration.test.ts';
const RI = 'apps/api/src/modules/safety/reports.integration.test.ts';
const RISK = 'apps/api/src/modules/safety-risk/safety-risk.test.ts';
const RPI = 'apps/api/src/modules/safety-reports/safety-reports.integration.test.ts';
const RPU = 'apps/api/src/modules/safety-reports/safety-reports.test.ts';
const RR = 'apps/api/src/modules/safety/report-routes.test.ts';
const RU = 'apps/api/src/modules/safety/reports.test.ts';
const SEEDS = 'packages/db/src/schema/seeds.test.ts';
const SPI = 'apps/api/src/modules/discovery/spec-profile.integration.test.ts';
const SRI = 'apps/api/src/modules/safety-rules/safety-rules.integration.test.ts';
const STI = 'apps/api/src/modules/member-administration/standing.integration.test.ts';
const STU = 'apps/api/src/modules/member-administration/standing.test.ts';
const TS = 'packages/contracts/src/abuse-rules/trust-signals.test.ts';
const URG = 'apps/worker/src/jobs/reports-urgent-notify.integration.test.ts';

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      `${RI} › rule 1: the reported member is never told: no notice, no inbox item, no frame, and the answer names nobody`,
      `${RU} › rule 1: a subject the caller cannot see is 404 and files nothing`,
      `${MS} › rule 1: one's own report names no member`,
    ],
  },
  2: {
    proof: [
      `${RI} › rule 2 and rule 5: severity and due time from the reason; one open case per reported member`,
      `${RU} › rule 2: severity and due time come from the reason`,
      `${G} › rules 2 and 13: the seeded reasons: harass and minor are due in 60 minutes at severity 5, offline and the rest in 24 hours`,
      `${URG} › a non-urgent reason, or a resolved report, rings no one`,
    ],
    note: 'Notify on creation: reports.urgent_notify (P-0651), the whole file; one of its tests is cited.',
  },
  3: {
    proof: [
      `${RI} › rule 3: a chat report freezes the pair’s messages; without a conversation it asks for none`,
      `${RI} › rule 3: a call report freezes its time and duration only`,
      `${RU} › rule 3: include_messages false, a context that is not a chat, or no conversation freeze nothing (GAP-MOD09-36)`,
      `${D100} › rule 3: the newest messages of the pair are frozen with the named fields only, oldest first`,
    ],
  },
  4: {
    proof: [
      `${G} › rule 4: frozen evidence outlives its conversation, its messages and a block of the pair`,
      `${RET} › expired against live: resolved 13 months ago is deleted; 11 months ago and unresolved are kept`,
      `${D105} › GAP-MOD09-39: a reported member is erased and the report and its evidence stay`,
    ],
  },
  5: {
    proof: [
      `${RU} › rule 5: every report opens or joins a case with its severity and due time`,
      `${RI} › rule 2 and rule 5: severity and due time from the reason; one open case per reported member`,
    ],
  },
  6: {
    proof: [
      `${RR} › rule 6: reports.user allows the day’s reports and answers 429 after them`,
      `${RI} › rule 6: nobody reports themselves`,
      `${RU} › rule 6: nobody can report themselves (422 self), named or as a subject owner`,
    ],
  },
  7: {
    proof: [
      `${RI} › rule 7: also_block files the report and blocks the member in one transaction`,
      `${RU} › rule 7: also_block blocks the reported member in the same transaction, from the report surface`,
    ],
  },
  8: {
    proof: [
      `${RI} › rule 8: a money report writes the trust signal and is counted once per reporter`,
      `${RU} › rule 8: a money report writes the trust signal and counts once per reporter`,
      `${D100} › rule 8: the money.reports rule is seeded inactive, velocity with auto_restrict on reports`,
      // P-0680 (#709): the restriction itself, pending review.
      `${AUTO} › plan rule 8: a money.reports hit is a money_reports restriction`,
      `${AUTO} › a hit restricts with no end, opens the review case, sends N21, audits, and is stamped`,
    ],
    note: 'The threshold stays owner-open (GAP-MOD09-38, a DECISION, not blocking).',
  },
  9: {
    proof: [
      `${BI} › rule 9: a block hides the pair both ways at once and ends the intro; no frame inside the window`,
    ],
    note: 'The hide in My Specs, Likes, Groups and DMs is also proven by MOD-07, MOD-08 and MOD-12 tests under their own numbering.',
  },
  10: {
    proof: [
      `${BI} › rule 10: Undo inside the window restores the conversation and writes no cooldown; a repeat is a no-op`,
      `${BI} › rule 10: an unblock from H5 has its Undo: blocking again at once hides the pair again, with a new Undo window`,
      `${BI} › rules 10–11, list unblock after the window: finalized (match blocked, conversation closed blocked), cooldown both ways, told as unmatched`,
      `${FIN} › an Undo in time is never finalized`,
    ],
  },
  11: {
    proof: [
      `${BI} › rules 10–11, list unblock after the window: finalized (match blocked, conversation closed blocked), cooldown both ways, told as unmatched`,
    ],
  },
  12: {
    proof: [
      `${BI} › rule 12: the member blocked observes exactly what a member nobody blocked observes`,
      `${MS} › rule 12: no route can answer \`blocked\``,
      `${SPI} › MOD-09 rule 12 (GAP-MOD09-25): a blocked pair reads as an unknown member on D4, both ways: no profile, no photos`,
    ],
  },
  13: {
    proof: [
      `${CI} › rule 13: claim-next takes harass and escalated cases before an older, lower-priority case`,
      `${CI} › rule 13: a possible minor is worked first: claim-next takes it before an older, overdue offline case`,
      `${CS} › rule 13: the queue sorts by priority, then due time, by default`,
      `${G} › rules 2 and 13: the seeded reasons: harass and minor are due in 60 minutes at severity 5, offline and the rest in 24 hours`,
    ],
  },
  14: {
    proof: [
      `${CI} › rule 14: a live claim is 409; one idle past the timeout may be taken`,
      `${RC} › MOD-09 rule 14: an A14 report case claimed past the timeout goes back to the queue; a fresh claim stays`,
    ],
  },
  15: {
    proof: [
      `${CI} › rule 15: a queue scope sees its unclaimed cases and own claims; others are 404`,
      `${CI} › rule 15: a city scope sees no case and claims none`,
      `${RPI} › rule 15: the list holds the caller’s scope only; a report out of scope is 404`,
    ],
  },
  16: {
    proof: [
      `${RPI} › rules 16–17: frozen evidence only, roles not names, signed media, no-store, one audit row per open with its reason`,
      `${RPI} › evidence needs a step-up: a stale one is 403 reauth_required; no reason is 422; nothing audited`,
      `${API} › rule 16 for appeals: evidence needs a fresh step-up; a stale one is 403 reauth_required and audits nothing`,
      `${RPU} › evidence isolation: no admin module reads the live messages table`,
      `${RPU} › evidence isolation, every MOD-09 admin module: none reads a message body; the risk view counts warned messages only`,
      `${CS} › rule 16: evidence answers no-store, and no admin schema is named for live messages`,
      `${G} › evidence isolation: the admin login cannot select a message body (42501)`,
    ],
  },
  17: {
    proof: [
      `${RPI} › rules 16–17: frozen evidence only, roles not names, signed media, no-store, one audit row per open with its reason`,
      `${RPI} › rule 17: the watermark names the viewing admin and the time of this open, fresh on each open`,
    ],
  },
  18: {
    proof: [
      `${CI} › rule 18: an applied sanction actions the report and queues N22 to the reporter`,
      `${CI} › rules 18 and 21: dismiss closes the case and the report, writes the ledger, sends no N22`,
    ],
  },
  19: {
    proof: [
      `${AGE} › rule 19: a request hides the profile as age_check, waits the case, writes the ledger and the audit`,
      `${AGE} › rule 19: failed: banned with reason minor through MOD-05; the profile stays hidden; 202 when sent for approval`,
      `${AGX} › overdue with no ID: expired, the case back in the queue (claim cleared, SLA kept); the rest untouched; a rerun changes nothing`,
    ],
  },
  20: {
    proof: [
      `${CI} › rule 20: a ban sent for approval answers 202 and keeps the case claimed`,
      `${BAN} › rule 20: a case ban waits for a second admin, audited under users.ban; approved, it bans and decides the case`,
    ],
    note: 'The ban half. The erasure half has no case-decision path: erasure is MOD-16 (erasure.run, P-0692, P-0697), GAP-MOD09-86.',
  },
  21: {
    proof: [
      `${LED} › rule 21: no login updates or deletes a moderation action, the owner included; the row stays as written`,
      `${API} › rule 21: overturning a warning writes a reversing row; the original stays`,
      `${CI} › rules 18 and 21: dismiss closes the case and the report, writes the ledger, sends no N22`,
    ],
  },
  22: {
    proof: [
      `${MAC} › rules 22 and 23: a warning is appealed once, by its member, inside the window; a reversed or old one is not`,
      `${M05} › ck_appeal_target: exactly one of restriction and action, each appealed once`,
      `${STI} › one appeal per sanction, also when two arrive at once`,
    ],
  },
  23: {
    proof: [
      `${MAC} › rules 22 and 23: a warning is appealed once, by its member, inside the window; a reversed or old one is not`,
      `${STU} › the appeal window closes exactly window_days after the sanction`,
      `${STI} › an appeal opens an appeal case due within appeals.sla_hours, linked both ways`,
    ],
  },
  24: {
    proof: [
      `${API} › rule 24 at decide: the original decider is refused even holding the claim`,
      `${API} › the list: in scope only, with the original decision and can_decide (rule 24)`,
    ],
  },
  25: {
    proof: [
      `${API} › rule 25: an overturn lifts the sanction, credits owed paid days first, and records the lift`,
      `${BAN} › rule 25: overturning a ban files its unban; approved, the ban lifts and the appeal is overturned; rejected, it stays in review`,
    ],
  },
  26: {
    proof: [
      `${LI} › rule 26: earlier sanctions count in their category, inside the look-back, unless reversed`,
      `${CI} › rule 26: a sanction off the ladder needs a reason; a stale ladder version is refused`,
    ],
  },
  27: {
    proof: [
      `${LI} › rule 27: read with its version, change only through an approval, version up by one`,
      `${LAD} › minor ends in one ban`,
    ],
  },
  28: {
    proof: [
      `${SRI} › rule 28: a new rule is an approval; the requester never approves it; a key in use is 409`,
      `${D98} › rule 28: an edit of what the evaluator reads bumps the version; nothing else does`,
    ],
  },
  29: {
    proof: [
      `${PAT} › rule 29: back-references and lookarounds are refused`,
      `${ARI} › rule 29 and rule 31: a refused pattern never runs and its failure row holds no text`,
      `${D98} › rule 29: no more than abuse_rules.max_active_regex_per_surface active regex rules on a surface`,
    ],
  },
  30: {
    proof: [
      `${AR} › rule 30: auto_restrict on a text rule is ignored; on a velocity rule its hit is the request`,
      `${D98} › rule 30: auto_restrict is refused on keyword and regex rules`,
      `${CS} › rule 30: auto_restrict only for velocity and classifier rules; keyword and regex need a pattern`,
    ],
  },
  31: {
    proof: [
      `${AR} › rule 31: hits and failures carry ids, the surface and enums, never the text`,
      `${ARI} › rule 31: a hit is stored with ids and enums only, never the text`,
      `${SRI} › rule 31: the test panel records nothing, keeps counts only, and is rate-limited`,
    ],
  },
  32: {
    proof: [
      `${ARI} › rule 32: the contact-detail filter covers nicknames, names, bios, job titles, group names and DM notes`,
      `${D98} › rule 32: the contact-detail rule covers nicknames, names, bios, job titles, group names and DM notes`,
    ],
  },
  33: {
    proof: [
      `${TS} › rule 33: the member API document names no trust value`,
      `${RISK} › rule 33: no member operation names blocks of another member or a trust signal`,
      `${D98} › rule 33: the member API writes trust signals but cannot read, change or delete them`,
    ],
  },
};

const GATE_ITEMS: Record<string, string[]> = {
  'contracts on both surfaces': [
    `${CS} › each route and its permission (plan §4.1, TRX-026, TRX-276)`,
    `${MS} › seven routes on /v1, in build order`,
  ],
  'permission, scope, step-up and approval for every admin route': [
    `${GR} › every MOD-09 admin route: a catalogued permission, 403, 404 on one row, reauth_required for a step-up permission, 202 for an approval write`,
  ],
  'evidence isolation': [
    `${RPU} › evidence isolation, every MOD-09 admin module: none reads a message body; the risk view counts warned messages only`,
    `${G} › evidence isolation: the admin login cannot select a message body (42501)`,
  ],
  'seeds against a migrated database': [
    `${G} › rules 2 and 13: the seeded reasons: harass and minor are due in 60 minutes at severity 5, offline and the rest in 24 hours`,
    `${SEEDS} › catalogues: option sets, options, prompts, message effects, report reasons`,
    `${D97} › GAP-MOD09-08: the two sourced keys are seeded; the unsourced ones are not`,
  ],
};

const ROOT = new URL('../../../../../', import.meta.url);

/** The titles of a file's plain `test(...)` calls (as in MOD-05's gate rules). */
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

const missing = async (proofs: readonly string[], label: string): Promise<string[]> => {
  const problems: string[] = [];
  for (const proof of proofs) {
    const [path, title] = proof.split(' › ');
    if (!path || !title || !(await testTitles(path)).has(title))
      problems.push(`${label}: ${proof}`);
  }
  return problems;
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

describe("MOD-09's API gate: rules 1–33", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 33 }, (_, i) => i + 1),
    );
  });

  test('every rule is proven; none waits', () => {
    const rules = (keep: (row: Row) => boolean) =>
      Object.entries(GATE_RULES)
        .filter(([, row]) => keep(row))
        .map(([rule]) => Number(rule));
    expect(rules((row) => row.proof.length === 0)).toEqual([]);
    expect(rules((row) => row.pending !== undefined)).toEqual([]);
  });

  test('each proof is a plain, non-skipped test in the named file, and names its rule', async () => {
    const problems: string[] = [];
    for (const [rule, row] of Object.entries(GATE_RULES)) {
      problems.push(...(await missing(row.proof, `rule ${rule}`)));
      // The exit gate: "a passing test that names the rule".
      if (!row.proof.some((proof) => namesRule(proof.split(' › ')[1] ?? '', Number(rule)))) {
        problems.push(`rule ${rule}: no proof's title names it`);
      }
    }
    expect(problems).toEqual([]);
  });

  test('each API gate item (plan §8.2) names plain tests that exist', async () => {
    const problems: string[] = [];
    for (const [item, proofs] of Object.entries(GATE_ITEMS)) {
      if (proofs.length === 0) problems.push(`${item}: no proof`);
      problems.push(...(await missing(proofs, item)));
    }
    expect(problems).toEqual([]);
  });
});
