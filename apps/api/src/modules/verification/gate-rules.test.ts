import { describe, expect, test } from 'bun:test';
/**
 * MOD-06 API gate, rules 1–25 (plan §4.3; §8 "API gate": "rules 1–25 covered by tests (25 on the
 * disabled path)"; P-0966, TRX-741): each rule names the tests that prove it, as `path › title`
 * from the repository root. A title must be a plain `test(` in that file, not skipped, `.todo`,
 * `.if` or `.each`. Database tests run against PostgreSQL 16 in CI. Unlike MOD-12's exit gate,
 * MOD-06's asks that each rule be covered, not that a title name it, so titles are not checked for
 * "rule n".
 *
 * - `proof`: the tests on this branch.
 * - `pending`: a part of the rule whose proof waits on a named task (the task first).
 * - `note`: what a row does not cover, and where that is recorded.
 *
 * Stand-ins (owner go-live items, each refusing in production so no member is passed, charged or
 * recorded as deleted by a stand-in): the AWS Face Liveness adapter (GAP-MOD06-19), the number-type
 * lookup (GAP-MOD06-14), the vendor deletion of templates and videos (GAP-MOD06-23) and the
 * production badge payment wiring (GAP-MOD06-25, GAP-MOD10-71). Their refusals are proved under
 * `STAND_INS` below.
 */
interface Row {
  proof: string[];
  pending?: string;
  note?: string;
}

const V = 'apps/api/src/modules/verification';
const W = 'apps/worker/src/jobs';
const ADI = `${V}/admin-review.integration.test.ts`;
const ADU = `${V}/admin-review.test.ts`;
const BAI = `${V}/badge.integration.test.ts`;
const BAU = `${V}/badge.test.ts`;
const CAR = `${V}/carrier-disabled.test.ts`;
const LVI = `${V}/liveness-step.integration.test.ts`;
const LVU = `${V}/liveness-step.test.ts`;
const PHI = `${V}/phone-step.integration.test.ts`;
const PHU = `${V}/phone-step.test.ts`;
const PRI = `${V}/pending-replay.integration.test.ts`;
const SBI = `${V}/submission.integration.test.ts`;
const SBU = `${V}/submission.test.ts`;
const VFI = `${V}/verification.integration.test.ts`;
const VFR = `${V}/verification-routes.test.ts`;
const MOD = 'packages/db/src/schema/badge-models.test.ts';
const APR = 'packages/db/src/badge-approval.test.ts';
const CS54 = 'packages/db/src/change-set-0054.test.ts';
const CS64 = 'packages/db/src/change-set-0064.test.ts';
const CS77 = 'packages/db/src/change-set-0077.test.ts';
const CS88 = 'packages/db/src/change-set-0088.test.ts';
const SEEDS = 'packages/db/src/schema/seeds.test.ts';
const MI = 'apps/api/src/modules/member-identity';

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      'apps/api/src/modules/billing/web-checkout-store.integration.test.ts › rule 1 (P-0818): a paid Black Badge is a product, never a subscription: no live plan to change or cancel',
      'apps/api/src/modules/billing/web-checkout.test.ts › rule 1 (P-0818): the Black Badge is never a plan: no route starts or changes a subscription to it',
    ],
  },
  2: {
    proof: [
      `${MOD} › badge_applications: submitted needs a payment and a submit time; needs_fix needs a step and a reason; a decision needs its time`,
      `${CS77} › a draft records steps and is submitted only with the member’s own Black Badge purchase`,
      `${SBI} › 402 payment_required without a purchase; a real purchase pays; no purchase is reused`,
      `${SBI} › steps not done: refused before payment, nothing written`,
    ],
  },
  3: {
    proof: [
      `${MOD} › badge_applications: one open application per member; a decided one does not count (uq_badge_open)`,
      `${BAI} › one open application (rule 3): a second draft is the first; context is ignored once open`,
      `${SBI} › two submits at once: one is submitted, the other is refused`,
    ],
  },
  4: {
    proof: [
      `${BAI} › resume after any step: recorded steps stored, derived ones read from state (rule 4)`,
      `${BAU} › a new application is on phone; recorded steps move it along in stepper order`,
      `${BAU} › everything done but paying is on pay; all done stays on pay`,
    ],
  },
  5: {
    proof: [
      `${PHI} › rule 5: a number another account verified is held, and saving it answers null`,
      `${PHU} › VoIP and virtual numbers are refused (rule 5)`,
      `${PHU} › refusals come before any code: VoIP, an unknown country, a country not allowed (P-1049), a cap reached (P-1049)`,
      `${PHU} › P-1049 (M4): a number another account holds starts like any other; number_in_use comes only at confirm`,
      `${PHU} › unwired, both answer 503; without a token, 401; a bad body, 422`,
    ],
    note: 'E.164: the 422 route test sends a non-E.164 number. The VoIP refusal runs on stubbed lookups; the real lookup is a stand-in (GAP-MOD06-14).',
  },
  6: {
    proof: [
      `${MI}/domain.test.ts › a code is six digits, drawn below 10^6, leading zeros kept`,
      `${MI}/credential-core.test.ts › the sixth send to a number in an hour is 429 rate_limited`,
      `${MI}/credential-core.test.ts › wrong SMS codes: tries_left 2 then 1, the third locks for 1800 s`,
      `${MI}/credential-core.test.ts › a second code inside otp.resend_seconds is 409 cooldown with until`,
      `${MI}/credential-core.integration.test.ts › rule 6: the table refuses a code that lives longer than ten minutes`,
      `${PHU} › issues a phone_verify code, keeps the number for confirm, sends it in the member’s language`,
      'apps/api/src/modules/notifications/notifications.test.ts › Twilio sends through its Messaging Service when Termii is not set',
    ],
    note: 'The code rules are MOD-03’s OTP service (its gate rules 6–7), which the phone step uses. The badge contract offers SMS and WhatsApp, not voice, and the Termii/Twilio choice is by configuration with no runtime failover: GAP-MOD06-30 (raised by P-0966, not blocking).',
  },
  7: {
    proof: [
      `${LVU} › refusals before the vendor is asked: consent (rule 7), main photo, no try left (rule 8)`,
      `${LVI} › no consent, no accepted main photo, another member’s session`,
      `${LVI} › rule 7: the biometric consent the face check relies on carries its document version and time; one without a version is never recorded`,
      `${CS54} › answers the latest record of the kind: none false, granted true, withdrawn false`,
    ],
  },
  8: {
    proof: [
      `${LVI} › three tries per application, then locked; manual review once, after the last`,
      `${LVU} › manual review only after the last try (rule 8), once, then review with no tries left`,
      `${LVU} › badge.liveness_attempts: whole numbers of at least 1, never above the CHECK’s 3`,
      `${MOD} › verification_records and liveness_sessions: attempt bounds; one row per vendor session`,
    ],
  },
  9: {
    proof: [
      `${LVU} › rule 9: a result the client reports is refused 422 before anything is asked; only the vendor’s answer decides`,
      `${LVU} › a pass is fetched from the vendor, recorded and marks face_check; repeating answers the same`,
      `${LVU} › still pending at the vendor: retryable 409 with cause vendor_pending, nothing recorded`,
      `${CS88} › results, manual review and records are no longer written directly (42501)`,
    ],
  },
  10: {
    proof: [
      `${W}/liveness-template.integration.test.ts › the same face on another account is linked for review; a ban-retained one sends the session to manual review`,
      `${W}/liveness-template.integration.test.ts › a photo accepted before the face check is hidden when it then fails the match (rule 10)`,
      `${W}/liveness-template.integration.test.ts › each trigger alone sends the session to manual review: a ban-retained template, a banned account`,
      `${CS77} › app_api reads neither the template nor its fingerprint; the admin API reads the fingerprint`,
    ],
  },
  11: {
    proof: [
      'apps/api/src/modules/discovery/spec-quota.integration.test.ts › PENDING_REVIEW is capped at 25 with the Black Badge upsell too',
      'packages/db/src/discovery.test.ts › a Like or Somewhat below ACTIVE is refused (42501, hint black_badge); nothing is written',
      'apps/api/src/modules/member-profile/media.integration.test.ts › MOD-06 rule 11: a member in PENDING_REVIEW stages media to PENDING_REVIEW’s own entitlement values, read from role_entitlements',
      `${SBI} › submit: submitted, paid, SLA from badge.sla_hours, case queued, role PENDING_REVIEW`,
    ],
  },
  12: {
    proof: [
      `${SBI} › submit: submitted, paid, SLA from badge.sla_hours, case queued, role PENDING_REVIEW`,
      `${SBI} › the SLA follows badge.sla_hours as set in A24, at submit and in status`,
      `${CS88} › a member’s submit gets now() + badge.sla_hours (seeded 24); the member never writes it`,
      `${SBU} › badge.sla_hours: a positive whole number, else the seeded 24`,
    ],
  },
  13: {
    proof: [
      `${ADI} › approve: approved, verified, ACTIVE, badge grant, case decided, ledger, N12, audited`,
      `${APR} › a reviewer approves: approved, verified, ACTIVE, grant, case decided, ledger row`,
      `${APR} › rule 13: with a live plan the approval lands on the plan’s role: Premium on CLASSIC, Gold on SUPER`,
      `${W}/badge-autodecide.integration.test.ts › every rule passes: approved automatically, verified, N12 queued, audited as the system`,
      'apps/api/src/modules/discovery/reactions.integration.test.ts › P-0776 end to end: a refused Like is stored by MOD-06, then replayed once after approval through the live path',
      `${PRI} › GET /v1/badge and /v1/badge/status replay first (recovery after a crash)`,
    ],
    note: 'The pending action is replayed on the member’s next badge read after the approval, not inside the decision: the accepted P-0776 design (coordinator, 24 Dec 2026).',
  },
  14: {
    proof: [
      `${ADI} › needs fix: one step to redo, no charge, N13, audited badge.needs_fix; bad input refused`,
      `${ADU} › needs fix: exactly one step, never pay; reason and member message required (rule 14)`,
      `${W}/badge-reminders.integration.test.ts › needs-fix: N13 again with the step, after the seeded 24 hours, once`,
      `${SBI} › fix a recorded step: refused until redone, then submitted again, case re-queued, no charge`,
      `${SBU} › pay is never a fix step: no new charge`,
    ],
  },
  15: {
    proof: [
      `${W}/badge-refund.integration.test.ts › a refused, not-fraud application is refunded once by the system and its refund stored`,
      `${ADI} › not approved: BASIC, N29, case decided, audited badge.not_approve; refund_id left null`,
      `${ADI} › decide never refunds: refunds are the worker job badge.refund (rule 15)`,
      `${W}/badge-refund.integration.test.ts › never twice: a second run, a second worker at once, or a retry after a lost update`,
    ],
  },
  16: {
    proof: [
      `${ADI} › not approved for fraud: no refund or notice; also ban without users.ban: decision kept, cause permission`,
      `${ADI} › also ban with users.ban: the member.ban approval is asked, or unavailable while no executor is registered`,
      `${ADU} › with users.ban: the approval is asked and its id recorded on the case`,
      `${W}/badge-refund.integration.test.ts › never refunded: fraud, approved, a re-verification, a reused purchase, a purchase already refunded`,
    ],
    note: 'The second confirmation "No refund will be issued" is the admin console’s copy: MOD-06-ADM (coordinator, 24 Dec 2026).',
  },
  17: {
    proof: [
      `${ADI} › claim: in review and audited badge.claim; another reviewer gets 409 naming the holder`,
      `${ADI} › release: back to the queue and audited badge.release; only the holder releases`,
      `${W}/badge-review-release.integration.test.ts › the stale claim goes back to the queue; a fresh one stays`,
      `${APR} › a reviewer must hold the claim; the system never takes a claimed case`,
    ],
  },
  18: {
    proof: [
      `${ADI} › decide refuses while a vendor result is pending (409) or the payment is missing (402)`,
    ],
  },
  19: {
    proof: [
      `${ADI} › rule 19: no answer carries a liveness vendor session id or vendor reference`,
      `${LVU} › session then result; manual review; no template or video in any answer (rule 19)`,
      `${ADI} › detail: the review screen, masked, audited as badge.view; unknown is 404`,
    ],
  },
  20: {
    proof: [
      `${W}/liveness-purge.integration.test.ts › decided applications’ videos go, and any video past 30 days; open ones stay`,
      `${W}/liveness-purge.integration.test.ts › a vendor failure is logged and retried next run; the rest still go`,
      `${CS64} › reminders every 15 minutes, the refund every 5, the liveness purge daily`,
    ],
    note: 'The video is held only at the vendor (no copy is stored here); the vendor deletion is a stand-in until the AWS adapter (GAP-MOD06-23).',
  },
  21: {
    proof: [
      `${VFI} › rule 21: withdrawal records the consent, marks the template, drops the badge and verified, and leaves billing`,
      `${VFR} › outside the re-auth window the withdrawal is refused before the store is asked`,
      'apps/api/src/modules/member-profile/media.integration.test.ts › photos and clips are refused only while biometric consent is withdrawn: none, granted and re-granted upload; withdrawn is 403 consent_missing (rule 7)',
      `${W}/face-template-delete.integration.test.ts › deletes each withdrawn template at the vendor with its opened reference, then records it and drops what we held`,
      `${VFI} › withdrawal never leaves a paid role on an unverified member, whatever the plan`,
    ],
  },
  22: {
    proof: [
      `${MOD} › pending_actions: one open action per gate; kinds and gates are checked`,
      `${PRI} › nothing replays before verification, after expiry, for another gate, or without a replayer`,
      `${PRI} › a verified member: a Like or a Somewhat replays once with its id as the key`,
      `${PRI} › two callers at once (decide and a status read): the action runs once`,
      `${BAI} › an expired pending action is not shown on B0`,
    ],
  },
  23: {
    proof: [
      `${V}/reverification.integration.test.ts › rule 23: a forced re-verification opens a new application at face_check on the original purchase; the member stays verified; after the face check the submit charges nothing; the approval completes the request`,
      `${V}/reverification.integration.test.ts › rule 23: refusals write nothing: a request already open, a member never verified, no purchase to carry, only a refunded one, an application already open`,
      'apps/api/src/modules/member-administration/member-actions.test.ts › MOD-06 rule 23: re-verification is asked under users.reverify and answers the open request',
      `${MOD} › reverification_requests: one open per member; completed needs its application and time; cancelled its time; reason format`,
    ],
    note: 'Triggered by A11 "Ask to re-verify" (MOD-05 plan §4.1, P-0967). No deadline yet: an open request never lapses on its own (GAP-MOD06-31); no member notice yet (GAP-MOD06-32, blocks production).',
  },
  24: {
    proof: [
      `${PHU} › MOD-06 rule 24: a log scan at debug level over the phone step finds no code`,
      `${LVU} › MOD-06 rule 24: a log scan at debug level over the face check finds no vendor token or face score`,
      `${MI}/sign-in.integration.test.ts › rule 27, API gate: a log scan at debug level finds no password, code or token`,
      'packages/redaction/src/log.test.ts › drops sensitive fields at any depth and keeps the rest',
      'packages/redaction/src/errors.test.ts › a Sentry event carrying the error is scrubbed (message, exception value, breadcrumbs)',
    ],
  },
  25: {
    proof: [
      `${CAR} › rule 25: no API or worker code writes a carrier_checks row`,
      `${CAR} › rule 25: no member route or webhook answers for the carrier check: 404`,
      `${CAR} › rule 25: the member app has no GD1 screen and no carrier call`,
      `${SEEDS} › feature_flags: the 11 launch switches, every enabled one at 100%`,
      `${SEEDS} › vendor_settings: 13 vendors, no secret referenced, carrier off`,
    ],
    pending:
      'MOD-06-API-09 (DEC-022, after launch): the live half, the carrier check itself behind verification.carrier_check (GAP-MOD06-10)',
  },
};

/** What waits, and on which task: the gate is claimed when only these remain. */
const PENDING: Record<number, string> = {
  25: 'MOD-06-API-09',
};

/** The stand-ins' production refusals (see the header). */
const STAND_INS: string[] = [
  `${LVU} › outside production it opens sessions and passes; in production it refuses with 503`,
  `${PHU} › the lookup placeholder accepts as unknown, and refuses in production (GAP-MOD06-14)`,
  'apps/worker/src/verification/liveness-vendor.test.ts › anywhere else every call throws, so nothing is recorded as deleted',
  'apps/worker/src/verification/liveness-template.test.ts › the placeholder refuses in production and claims no duplicate elsewhere',
  `${SBI} › production reads real purchases only: no purchase is 402, and no sandbox purchase is minted`,
];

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

const missing = async (proofs: string[]) => {
  const problems: string[] = [];
  for (const proof of proofs) {
    const [path, title] = proof.split(' › ');
    if (!path || !title || !(await testTitles(path)).has(title)) problems.push(proof);
  }
  return problems;
};

describe("MOD-06's API gate: rules 1–25", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 25 }, (_, i) => i + 1),
    );
  });

  test('every rule has proofs, or waits as a whole on its task; only the parts in PENDING wait', () => {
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
    expect(Object.keys(waiting).map(Number)).toEqual(Object.keys(PENDING).map(Number));
    for (const [rule, task] of Object.entries(PENDING)) {
      expect(waiting[rule]!.startsWith(task)).toBe(true);
    }
  });

  test('each proof is a plain, non-skipped test in the named file', async () => {
    const problems: string[] = [];
    for (const [rule, row] of Object.entries(GATE_RULES)) {
      for (const proof of await missing(row.proof)) problems.push(`rule ${rule}: ${proof}`);
    }
    expect(problems).toEqual([]);
  });

  test('each stand-in’s production refusal is a plain, non-skipped test', async () => {
    expect(await missing(STAND_INS)).toEqual([]);
  });
});
