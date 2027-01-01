import { describe, expect, test } from 'bun:test';
/**
 * MOD-11 API gate, rules 1–23 (plan §4.3; §8 "rules 1–23 tested"; exit gate §10 "every rule in 4.3
 * has a passing test named after its number"; P-0774, TRX-549): each rule names the tests that
 * prove it, as `path › title` from the repository root. A title must be a plain `test(` in that
 * file, not skipped, `.todo`, `.if` or `.each`. Database and Redis tests run against PostgreSQL 16
 * and Redis in CI.
 *
 * - `proof`: the tests on this branch.
 * - `pending`: a part of the rule whose proof waits on a named task (PENDING below).
 * - `note`: what a row does not cover, and where that is recorded.
 *
 * Rule 11 (push permission asked in context at the first match) is client behaviour, a mobile task
 * and not part of this gate (coordinator, 22 Dec 2026); the C7 screen's test names it
 * (`apps/mobile/src/components/set-up/notifications-screen.test.tsx`). Marketing e-mail is not sent
 * in v1 (`notifications.deliver`: `marketing_not_in_v1`), so the marketing halves of rules 6, 7 and
 * 21 are carried open under GAP-MOD11-85 (an owner decision, P-0612) and, for newsletter issues,
 * GAP-MOD11-07. A push, an e-mail and an SMS through the vendors' test modes on staging were a
 * launch item (coordinator, 22 Dec 2026); since P-1422 (TRX-1197; coordinator, 1 Jan 2027) they are
 * the gate item plan §8 names, waiting on MOD-11-OPS-01 (the owner's vendor accounts and staging
 * sends; GAP-MOD11-10, -11), so this file says the gate waits while they are open. Staging's e-mail
 * and bounce webhook evidence is #42's.
 */
interface Row {
  proof: string[];
  pending?: string;
  note?: string;
}
const ANN = 'apps/api/src/modules/notifications/announcements-admin.integration.test.ts';
const BADM = 'apps/api/src/modules/notifications/broadcasts-admin.integration.test.ts';
const BDOM = 'apps/api/src/modules/notifications/domain/broadcasts.test.ts';
const BFO = 'apps/worker/src/jobs/notifications-broadcasts.integration.test.ts';
const DEL = 'apps/worker/src/jobs/notifications-deliver.integration.test.ts';
const CS239 = 'packages/db/src/change-set-0239.test.ts';
const GATE = 'packages/db/src/notifications-gate.test.ts';
const LOGS = 'apps/api/src/modules/notifications/logs-admin.integration.test.ts';
const MPI = 'apps/api/src/modules/notifications/member-preferences.integration.test.ts';
const NL = 'apps/api/src/modules/newsletter/newsletter.integration.test.ts';
const OUT = 'packages/db/src/notification-outbox.test.ts';
const PREF = 'apps/api/src/modules/notifications/domain/preferences.test.ts';
const PRV = 'apps/api/src/modules/notifications/templates-preview.integration.test.ts';
const PUSH = 'apps/worker/src/jobs/notifications-push.integration.test.ts';
const PUT = 'apps/worker/src/notifications/push.test.ts';
const RCPT = 'apps/worker/src/jobs/notifications-receipts.integration.test.ts';
const TADM = 'apps/api/src/modules/notifications/templates-admin.integration.test.ts';
const THR = 'apps/worker/src/jobs/notifications-throttle.integration.test.ts';
const TPL = 'apps/api/src/modules/notifications/domain/templates.test.ts';
const UNS = 'apps/api/src/modules/notifications/email-unsubscribe.integration.test.ts';

/** Rules outside this gate, and why. */
const OUTSIDE: Record<number, string> = {
  11: 'client behaviour: a mobile task (MOD-11-MOB-01), not an API-gate item',
};

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      `${OUT} › rule 1: a rolled-back change leaves no notification`,
      `${OUT} › rule 1: a committed change carries one queued row per channel of the template`,
    ],
  },
  2: {
    proof: [
      `${OUT} › rule 2: a repeated dedupe key writes nothing more, on every channel`,
      `${BFO} › a resumed batch writes no duplicates (the job ran twice)`,
    ],
  },
  3: {
    proof: [
      `${DEL} › in-app: the inbox row written without secrets, whatever the e-mail switch`,
      // The four templates seeded push-only (N10, N25, N33, N34) list in_app since P-0831 (#817).
      `${CS239} › rule 3: every template that can push also lists in_app, the four seeded push-only ones included`,
    ],
  },
  4: {
    proof: [
      `${PREF} › the member's switch wins over the default; no row is the default (rule 4)`,
      `${DEL} › rules 4 and 5: a member's e-mail follows the category default or their switch`,
    ],
  },
  5: {
    proof: [
      `${PREF} › a transactional category is locked on without any required channel (rule 5)`,
      `${PREF} › 409 category_locked for turning a locked switch off (rule 5)`,
    ],
  },
  6: {
    proof: [
      `${PREF} › marketing reads on only with the switch and a current consent (rule 6)`,
      `${MPI} › marketing reads on only while the newest consent is granted`,
    ],
    note: '"Every marketing e-mail carries an unsubscribe link": marketing e-mail is not sent in v1 (GAP-MOD11-85, an owner decision).',
  },
  7: {
    proof: [
      `${PUSH} › inside quiet hours in the market time zone the push is silent (rule 7)`,
      `${PUT} › inside quiet hours a push is silent; outside it is not (rule 7)`,
    ],
    note: '"Marketing broadcasts wait until quiet hours end": marketing is not sent in v1 (GAP-MOD11-85, an owner decision).',
  },
  8: {
    proof: [
      `${TPL} › rule 8: only security templates bypass quiet hours`,
      `${TADM} › create refuses seeded codes, missing references and rule 8`,
      `${PUT} › a template that bypasses quiet hours is never silent (rule 8)`,
    ],
  },
  9: { proof: [`${PUSH} › discreet mode replaces the title and body (rule 9)`] },
  10: {
    proof: [
      `${THR} › rule 10: the older like folds in at once; the newest is held to the end of the window across the hour`,
      `${THR} › the newest waiting row of a key goes; older ones end collapsed; other keys are apart`,
      `${THR} › N10 in Lagos: held to 18:00, sent then; after 18:00 it waits for tomorrow; one a day`,
    ],
    note: 'N16 "exactly 24 h before the charge" is read as within the hour before 24 h: billing.trial_reminder runs hourly and sends once inside that window (coordinator, 22 Dec 2026); proved in MOD-10 (apps/worker/src/billing/billing-jobs.integration.test.ts, billing.trial_reminder).',
  },
  12: {
    proof: [
      `${PUSH} › a device the vendor says is gone is deactivated at once (rule 12)`,
      `${RCPT} › an ok receipt delivers the row; a gone device deactivates its token (rule 12)`,
    ],
  },
  13: {
    proof: [
      `${DEL} › rule 13: a suppressed address is not sent; an unsubscribe stops marketing only`,
      `${DEL} › rule 13: a sealed address is matched case-folded against the suppression list`,
      `${BADM} › rule 13 in the estimate: a transactional broadcast still reaches an unsubscribed-from-marketing address`,
      // "A hard bounce or complaint adds a suppression": P-0828 (#801).
      `${DEL} › rule 13 (P-0828): a Resend hard bounce becomes a suppression, so the next e-mail to that address is not sent`,
      `${DEL} › P-0828: a complaint suppresses; a soft or undetermined bounce does not; an unsubscribe is raised; run twice, nothing more`,
    ],
  },
  14: {
    proof: [
      `${DEL} › rule 14: a locale with no copy falls back to English, and the fallback is marked`,
      `${DEL} › rule 14's mark (P-1420): own-locale copy is marked with it; a part that falls back marks the row en`,
    ],
    note: '"Marked": the delivered row records the locale its copy was written in (notifications.copy_locale, P-1420, migration 0378; GAP-MOD11-15); the A25 preview reports the same (copy_locale).',
  },
  15: {
    proof: [
      `${BADM} › rule 15: schedule needs a fresh estimate and a second admin; the approval shows the estimate`,
      `${BFO} › the approved send time: a broadcast scheduled later writes nothing until it is due`,
    ],
  },
  16: {
    proof: [
      `${BFO} › rule 16: one row per active, reachable member and channel; nobody else is written`,
      `${BFO} › rate ceiling: no minute holds more than the ceiling across two concurrent broadcasts`,
    ],
  },
  17: {
    proof: [
      `${BADM} › rule 17 (GAP-MOD11-30): never security; transactional by template only; the template fits`,
      `${BDOM} › the category exists and is never security`,
    ],
  },
  18: {
    proof: [
      `${ANN} › rule 18: publishing to every member is a request; it cannot skip the approval`,
    ],
  },
  19: {
    proof: [
      `${PRV} › rule 19: test send: to the caller only, "[TEST]" subject, audited with the masked address`,
      `${PRV} › test send: no body field or header changes the recipient`,
    ],
  },
  20: {
    proof: [
      `${LOGS} › rule 20: a window: from inclusive, to exclusive, at most 90 days back`,
      `${LOGS} › parameters by name only: no value leaves`,
      `${LOGS} › the contact masked with its dial code, no number, no body; 24 h by default`,
    ],
  },
  21: {
    proof: [
      `${NL} › rule 21: sign-up → confirm → preferences → unsubscribe, with nothing stored in clear`,
      `${NL} › the same address twice: one e-mail in 24 h, another after; confirmed and suppressed get none`,
      `${NL} › a confirmation token older than the confirmation window is expired (410)`,
    ],
    note: 'No newsletter issue is sent in v1, so the sending list and the newsletter mail’s List-Unsubscribe headers are carried under GAP-MOD11-07 (sending newsletter issues, an owner decision) and GAP-MOD11-85; member mail carries them (P-0612).',
  },
  22: {
    proof: [
      `${GATE} › rule 22: a non-member address is held sealed with its hash, never in a plain column`,
      `${THR} › a non-member: once per sealed address, by its hash`,
    ],
  },
  23: {
    proof: [
      `${DEL} › rule 23 (P-0774): the job logs no message body, no code and no token, whether a row is sent or left waiting`,
      `${UNS} › the request log keeps the route, never the query (rule 23)`,
      `${DEL} › a vendor refusal is one attempt, failed with the failure kind only (GAP-MOD11-08)`,
    ],
  },
};

/** Plan §8's items besides the rules: what waits, and on which task. */
const GATE_ITEMS: Record<string, { proof: string[]; pending?: string }> = {
  'a Resend bounce creates a suppression': {
    proof: [
      `${DEL} › rule 13 (P-0828): a Resend hard bounce becomes a suppression, so the next e-mail to that address is not sent`,
    ],
  },
  // P-1422 (TRX-1197): no test in the repository can prove a delivery through a real vendor on
  // staging; the owner's sends are recorded by MOD-11-OPS-01, and this entry goes when they are.
  "a push, an e-mail and an SMS delivered on staging through the vendors' test modes": {
    proof: [],
    pending:
      "MOD-11-OPS-01: the owner's vendor accounts and staging sends (GAP-MOD11-10 push, GAP-MOD11-11 SMS)",
  },
};

/** The parts of rules that wait, by their task; with GATE_ITEMS' pending ones, GATE_WAITS. */
const PENDING: Record<number, string> = {};

/**
 * What the gate still waits on, by the task that closes it (P-1422, TRX-1197): the rules' PENDING
 * and plan §8's items that name a task. The gate is claimed only when this is empty.
 */
const GATE_WAITS = [
  ...Object.entries(PENDING).map(([rule, task]) => `rule ${rule}: ${task}`),
  ...Object.entries(GATE_ITEMS)
    .filter(([, row]) => row.pending !== undefined)
    .map(([item, row]) => `${item}: ${row.pending}`),
];

const ROOT = new URL('../../../../../', import.meta.url);

/** The titles of a file's plain `test(...)` calls (as in MOD-05's and MOD-09's gate rules). */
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

describe("MOD-11's API gate: rules 1–23", () => {
  test('every rule has exactly one row, or is named outside the gate with its reason', () => {
    expect(
      [...Object.keys(GATE_RULES), ...Object.keys(OUTSIDE)].map(Number).sort((a, b) => a - b),
    ).toEqual(Array.from({ length: 23 }, (_, i) => i + 1));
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
        .map(([rule, row]) => [rule, row.pending!]),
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
      // The exit gate: "a passing test named after its number" (a rule still waiting is exempt).
      if (
        PENDING[Number(rule)] === undefined &&
        !row.proof.some((proof) => namesRule(proof.split(' › ')[1] ?? '', Number(rule)))
      ) {
        problems.push(`rule ${rule}: no proof's title names it`);
      }
    }
    expect(problems).toEqual([]);
  });

  test('the gate is not claimed while anything waits: today only the staging sends (MOD-11-OPS-01)', () => {
    // When the owner's staging sends are recorded, their GATE_ITEMS entry goes and this list is
    // empty: the gate can then be claimed (plan §8).
    expect(GATE_WAITS).toEqual([
      "a push, an e-mail and an SMS delivered on staging through the vendors' test modes: MOD-11-OPS-01: the owner's vendor accounts and staging sends (GAP-MOD11-10 push, GAP-MOD11-11 SMS)",
    ]);
  });

  test("plan §8's items: each is proved, or names the task it waits on", async () => {
    const problems: string[] = [];
    for (const [item, row] of Object.entries(GATE_ITEMS)) {
      if (row.proof.length === 0 && row.pending === undefined) problems.push(`${item}: no proof`);
      for (const proof of row.proof) {
        const [path, title] = proof.split(' › ');
        if (!path || !title || !(await testTitles(path)).has(title)) {
          problems.push(`${item}: ${proof}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
