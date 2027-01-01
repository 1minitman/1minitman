import { describe, expect, test } from 'bun:test';
/**
 * MOD-10 API gate, rules 1–23 (plan §4.3; §8 "rules 1–23 covered by tests"; exit gate §10 "every
 * rule in 4.3 has a passing test named after its number"; P-0818, TRX-593): each rule names the
 * tests that prove it, as `path › title` from the repository root. A title must be a plain
 * `test(` in that file, not skipped, `.todo`, `.if` or `.each`. Database and Redis tests run
 * against PostgreSQL 16 and Redis in CI.
 *
 * - `proof`: the tests on this branch.
 * - `pending`: a part of the rule whose proof waits on a named task (PENDING below).
 * - `note`: what a row does not cover, and where that is recorded.
 *
 * Plan §8's other items: contracts and clients (CI's contract check), `pnpm check` (CI); the drift
 * view and the MOD-06 BadgePayment contract in GATE_ITEMS below. RevenueCat sandbox and
 * Flutterwave test-mode webhooks end to end on staging are a launch item (coordinator, 21 Dec
 * 2026), waiting on the owner's product and plan ids (GAP-MOD10-12).
 */
interface Row {
  proof: string[];
  pending?: string;
  note?: string;
}
const ABI = 'apps/api/src/modules/billing/admin-billing.integration.test.ts';
const ACC = 'apps/api/src/modules/member-identity/account.integration.test.ts';
const ADP = 'apps/api/src/modules/billing-adapters/billing-adapters.integration.test.ts';
const BG = 'packages/db/src/billing-guards.test.ts';
const BJ = 'apps/worker/src/billing/billing-jobs.integration.test.ts';
const CS115 = 'packages/db/src/change-set-0115.test.ts';
const CS125 = 'packages/db/src/change-set-0125.test.ts';
const CS232 = 'packages/db/src/change-set-0232.test.ts';
const CSN = 'apps/api/src/modules/safety-cases/case-sanctions.integration.test.ts';
const DSP = 'apps/worker/src/billing/disputes.integration.test.ts';
const EXB = 'apps/worker/src/jobs/exports-billing.integration.test.ts';
const FWS = 'apps/worker/src/billing/flutterwave-sync.integration.test.ts';
const MBI = 'apps/api/src/modules/billing/member-billing.integration.test.ts';
const MPC = 'apps/api/src/modules/member-plan-choices/member-plan-choices.integration.test.ts';
const MPCS = 'packages/contracts/src/schemas/member-plan-choices.test.ts';
const PLI = 'apps/api/src/modules/billing-plans/plans.integration.test.ts';
const RCS = 'apps/worker/src/billing/revenuecat-sync.integration.test.ts';
const SCI = 'apps/api/src/modules/safety-cases/safety-cases.integration.test.ts';
const RED = 'packages/redaction/src/telemetry.test.ts';
const REF = 'apps/api/src/modules/billing/refunds.integration.test.ts';
const RES = 'packages/entitlements/src/resolver.test.ts';
const RFS = 'apps/worker/src/billing/refund-sync.integration.test.ts';
const TRI = 'apps/api/src/modules/billing-trials/trials.integration.test.ts';
const TRS = 'apps/worker/src/billing/trial-sync.integration.test.ts';
const WC = 'apps/api/src/modules/billing/web-checkout.test.ts';
const WCS = 'apps/api/src/modules/billing/web-checkout-store.integration.test.ts';
const W02 = 'apps/worker/src/billing/billing-wrk02.integration.test.ts';

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      `${WCS} › rule 1 (P-0818): a paid Black Badge is a product, never a subscription: no live plan to change or cancel`,
      `${WC} › rule 1 (P-0818): the Black Badge is never a plan: no route starts or changes a subscription to it`,
      `${FWS} › the Black Badge on the web is recorded and marked to fulfil; nothing granted`,
      `${RCS} › GAP-MOD10-29: a store Black Badge is recorded and marked to fulfil; nothing is granted`,
    ],
  },
  2: {
    proof: [
      `${WC} › rule 2 (P-0593, GAP-MOD10-50): an app session is web_only on every web-only call, before any 503; a web session passes`,
    ],
  },
  3: {
    proof: [
      `${RCS} › rule 3: a purchase is applied once, after the re-query; a replay changes nothing`,
    ],
  },
  4: {
    proof: [
      `${CS115} › rule 4: a system grant raises the role and writes role_history; a revoke lowers it again`,
      `${CS115} › rule 4: no app login writes grants or role history itself`,
      `${CS115} › rule 4: users.role and plan change only inside a definer; other columns as before`,
    ],
  },
  5: {
    proof: [
      `${WC} › a plan: verified only (rule 6), one live subscription (rule 5), a loaded payment plan`,
      `${WCS} › rule 5 (P-0818): a held store subscription (on_hold) or a paused one is still live, so a new plan is refused`,
    ],
  },
  6: {
    proof: [
      `${WC} › a plan: verified only (rule 6), one live subscription (rule 5), a loaded payment plan`,
      `${WC} › rule 6 (P-0818): Gold, like Premium, needs a verified (Black Badge) member`,
    ],
    note: 'A store purchase by an unverified member cannot be refused at the store: it is honoured, flagged for review, and gated features still check verification (GAP-MOD10-101, DECISION, not blocking).',
  },
  7: {
    proof: [
      `${RCS} › rule 7: an upgrade applies at once; a downgrade waits for period end`,
      `${WC} › an upgrade is a checkout for the new plan whose first payment is the prorated amount: $9.75 − $1.67 = $8.08`,
      `${FWS} › cancel: stopped at Flutterwave, then recorded with the reasons; access kept; asking again stops nothing more`,
    ],
  },
  8: {
    proof: [
      `${MBI} › BL1 rule 8: a store plan has no card and the store's own subscription page`,
      `${MBI} › BL1 rule 8: a web plan shows its live card (brand, last four, expiry), no store link`,
      `${WC} › P-0516 routes: change 200, cancel 202, payment-method 200; idempotent; store-billed is 409`,
    ],
  },
  9: {
    proof: [
      `${BJ} › rule 9: N15 on days 1, 4 and 6, once each; nothing on the days between`,
      `${BJ} › day 8: a web plan lapses, its grant is revoked, the role recomputed, N17 once`,
    ],
  },
  10: {
    proof: [
      `${W02} › rule 10: due extras above the limit are deleted; the main photo and the shown slots stay`,
      `${W02} › a member entitled again (re-subscribed) gets the due slots back instead`,
      // The hide at the lapse itself (P-0820, migration 0232).
      `${CS232} › rule 10: a saved BL6 choice is kept as chosen, hidden for the key period from the lapse (P-1378); the partner is never made read-only`,
      `${CS232} › rule 10: a saved choice that leaves out the main photo still keeps it; the photos not chosen are hidden`,
      `${CS232} › rule 10: another reason is never touched: a moderation hide stays and does not count; a restricted read-only stays`,
      `${CS232} › rule 10: applied twice it changes nothing more; a role change without a plan drop hides nothing`,
      `${CS232} › rule 10: with lapse.hide_extras_days missing the extras are still hidden, with no end (never purged)`,
    ],
  },
  11: {
    proof: [
      `${CS232} › rule 11: without a choice the defaults: the lowest positions and the most recent conversations stay; the main photo always`,
      `${CS232} › rule 11: conversations: the most recently active stay open; a grant opens the most recent first`,
      `${CS232} › rule 11: a grant shows again only up to the limit: the limited rows are taken once, never rescanned (#786 CI)`,
    ],
  },
  12: {
    proof: [
      `${TRI} › rule 12: eligible, started (3 days, Premium), asked again the same; the same face elsewhere is refused and the refusal recorded with consent`,
      `${TRS} › a store trial is recorded under the keyed identity; the same face on another account is flagged trial_already_used, Premium kept`,
    ],
  },
  13: {
    proof: [
      `${REF} › refusals: App Store (rule 13), more than remains (rule 15), an unknown transaction`,
      `${RCS} › rule 13: a store refund is mirrored as a system refund and revokes access`,
      `${RFS} › Google Play is refunded through RevenueCat, which revokes in the store`,
    ],
  },
  14: {
    proof: [
      `${BG} › rule 14: an admin refund needs a second admin’s approval; the requester’s own is refused; a system refund is not gated; the threshold is 0`,
      `${REF} › an admin refund: asked, approved by another admin, requested once; the worker does the rest`,
    ],
  },
  15: {
    proof: [
      `${REF} › rule 15 counts requests waiting: two approved requests cannot both pass`,
      `${CS125} › two refunds of one transaction at once: the second waits for the first and is refused`,
    ],
  },
  16: {
    proof: [
      `${EXB} › rule 16: A23 revenue: daily totals in US cents only, never a member row; the production view leaves sandbox out`,
      `${ABI} › A23 revenue: the daily view, or the ledger with sandbox rows`,
    ],
  },
  17: {
    proof: [
      `${ABI} › rule 17: A21 price change: approved by a second admin, one new version with the current store id; a retry writes nothing`,
      `${PLI} › a closed price (valid_to set) never shows`,
    ],
  },
  18: {
    proof: [
      `${ACC} › MOD-10 rule 18: a matrix change is visible on the very next request, cache warm`,
      `${CS115} › rule 18: every statement changing role_entitlements raises the matrix version; no login writes it`,
      `${RES} › rule 18: a record cached under another matrix version is reloaded on the next request`,
    ],
  },
  19: {
    proof: [
      `${BG} › rule 19: payment_methods keeps a token reference only: no column for a card number or CVV; the last four refuse a full number`,
      `${FWS} › card expiry: MM/YY only`,
      `${RED} › a card-length digit run and a long opaque run are replaced`,
    ],
  },
  20: {
    proof: [
      `${WC} › rule 20 (P-0818): every web payment route needs an Idempotency-Key (400 idempotency_key_required)`,
      `${WC} › checkout and subscription answer the hosted link; a retried key answers the first one`,
    ],
  },
  21: {
    proof: [
      `${MPCS} › international: ISO countries, each once, at most five; an empty list clears`,
      `${MPC} › GD3: four cards give a tick for gold.briefing_refresh_months; the same version again answers that tick`,
      `${W02} › rule 21: a Gold member whose tick expired sees GD3 again; a live tick and a non-Gold member do not`,
    ],
  },
  22: {
    proof: [
      `${BG} › rule 22: no offer goes live while offers.enabled is off, on insert or on update`,
      `${ABI} › A22: offers are read-only; publishing is 409 offers_disabled and writes nothing`,
    ],
  },
  23: {
    proof: [
      `${DSP} › rule 23 (P-0818): a lost dispute never restricts the member by itself: no restriction, the account as it was`,
      // The suggestion (P-0870, TRX-645; GAP-MOD10-100, the owner's decision of 23 Dec 2026): a
      // chargeback review case in the A14 queue, confirmed or dismissed by a moderator.
      `${DSP} › rule 23 (P-0870): a lost dispute opens one chargeback review case for its member; nothing is applied`,
      `${DSP} › rule 23 (P-0870): the case is due after billing.chargeback_case_sla_minutes; a won or open dispute opens none`,
      `${DSP} › rule 23 (P-0870): a lost dispute with no case yet gets one at the next run, even with Flutterwave unset; an erased member gets none`,
      `${DSP} › rule 23 (P-0870): a decision Flutterwave already shows lost records it and opens the case, once`,
      `${SCI} › rule 23 (P-0870): a chargeback review case lists on A14 with the dispute’s ids and amount and the suggested chargeback restriction; a report case has neither`,
      `${SCI} › rule 23 (P-0870): a moderator confirms the suggestion through the normal sanction path, sourced chargeback; a report case’s restriction is the moderator’s`,
      `${SCI} › rule 23 (P-0870): dismissing a chargeback review case applies nothing`,
      `${CSN} › rule 23 (P-0870): a restriction confirmed on a chargeback review case is sourced chargeback; a suspension there stays the moderator’s`,
    ],
    note: 'The case SLA is a proposed 24 hours until the owner sets it (GAP-MOD10-102, not blocking). The A14 console view of the dispute and the suggestion is admin-client’s P-0872.',
  },
};

/** Plan §8's items besides the rules, each with its proof. */
const GATE_ITEMS: Record<string, string[]> = {
  // "v_role_drift empty after the test suite": the repair is proved here; empty on staging after
  // the end-to-end runs is the exit gate's own line, with those runs (a launch item).
  'role drift repaired': [
    `${W02} › a drifted role is repaired through refresh_member_role, with a restore for a billed member`,
    `${ABI} › A19 resync corrects a drifted role; an erased member is 404 and writes nothing`,
  ],
  'MOD-06 BadgePayment against the real adapter': [
    `${ADP} › BadgePayment (#415 shape): a submit claims a served purchase and clears its pending mark; refunds read back`,
  ],
};

/** What waits, and on which task: the gate is claimed when this is empty. */
const PENDING: Record<number, string> = {};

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

describe("MOD-10's API gate: rules 1–23", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 23 }, (_, i) => i + 1),
    );
  });

  test('every rule has proofs, but those PENDING names; each waiting part names its task', () => {
    expect(
      Object.entries(GATE_RULES)
        .filter(([rule, row]) => row.proof.length === 0 && PENDING[Number(rule)] === undefined)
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

  test("plan §8's items: each proof is a plain test in the named file", async () => {
    const problems: string[] = [];
    for (const [item, proofs] of Object.entries(GATE_ITEMS)) {
      for (const proof of proofs) {
        const [path, title] = proof.split(' › ');
        if (!path || !title || !(await testTitles(path)).has(title)) {
          problems.push(`${item}: ${proof}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
