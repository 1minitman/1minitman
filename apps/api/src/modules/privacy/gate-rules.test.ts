import { describe, expect, test } from 'bun:test';
/**
 * MOD-16 API gate, rules 1–30 (plan §4.3, §8, §10; P-0707, TRX-485): each rule names the tests that
 * prove it, as `path › title` from the repository root. A title must be a plain `test(` in that
 * file, not skipped, `.todo`, `.if` or `.each`. Database tests run against PostgreSQL 16 in CI.
 *
 * - `proof`: the tests on this branch.
 * - `open`: a rule with no proof, carried under the exit gate's last line ("Open gaps are resolved
 *   or have an owner and a date"): the gap, its owner and its date.
 * - `note`: what a row does not cover, and where that is recorded.
 *
 * The API gate's other items (plan §8) are `GATE_ITEMS`, checked the same way: a test that requests
 * each §4.1 endpoint, and the erasure and export integration tests on a member the test seeds.
 * `OPEN_ITEMS` are the gate items carried open, each with its gap.
 */
interface Row {
  proof: string[];
  open?: string;
  note?: string;
}
const ACC = 'apps/api/src/modules/member-identity/account.integration.test.ts';
const BA = 'apps/api/src/modules/billing-adapters/billing-adapters.integration.test.ts';
const CAT = 'apps/worker/src/jobs/catalogue.integration.test.ts';
const CR = 'apps/api/src/modules/privacy/consent-receipts.integration.test.ts';
const CRR = 'apps/api/src/modules/privacy/http/consent-receipt-routes.test.ts';
const CRT = 'apps/worker/src/jobs/contact-route.integration.test.ts';
const D0196 = 'packages/db/src/change-set-0196.test.ts';
const D0197 = 'packages/db/src/change-set-0197.test.ts';
const D0223 = 'packages/db/src/change-set-0223.test.ts';
const DJ = 'apps/worker/src/jobs/deletion-jobs.integration.test.ts';
const DU = 'apps/api/src/modules/privacy/deletions.test.ts';
const ER = 'apps/worker/src/jobs/erasure-run.integration.test.ts';
const ES = 'apps/worker/src/erasure/erasure-steps.test.ts';
const LD = 'apps/api/src/modules/legal-documents/domain/legal.test.ts';
const LDR = 'packages/db/src/legal-drafts.test.ts';
const LH = 'apps/api/src/modules/privacy/privacy-legal-holds.integration.test.ts';
const LI = 'apps/api/src/modules/legal-documents/legal-admin.integration.test.ts';
const LR = 'apps/api/src/modules/legal-documents/http/legal-admin-routes.test.ts';
const MSI = 'apps/api/src/modules/member-identity/member-setup.integration.test.ts';
const MSU = 'apps/api/src/modules/member-identity/member-setup.test.ts';
const MX = 'apps/worker/src/jobs/member-export.integration.test.ts';
const PAI = 'apps/api/src/modules/platform-config/platform-admin.integration.test.ts';
const PAU = 'apps/api/src/modules/platform-config/domain/platform-admin.test.ts';
const PCI = 'apps/api/src/modules/privacy/privacy-consents.integration.test.ts';
const PDI = 'apps/api/src/modules/privacy/privacy-deletions.integration.test.ts';
const PEV = 'apps/worker/src/retention/privacy-evidence.integration.test.ts';
const PRI = 'apps/api/src/modules/privacy/privacy-requests.integration.test.ts';
const PU = 'apps/api/src/modules/privacy/privacy.test.ts';
const PXI = 'apps/api/src/modules/privacy/privacy-exports.integration.test.ts';
const REC = 'apps/api/src/modules/privacy/privacy-rectify.integration.test.ts';
const RET = 'apps/api/src/modules/privacy/privacy-retention.integration.test.ts';
const SIN = 'apps/api/src/modules/member-identity/sign-in.integration.test.ts';
const STU = 'apps/api/src/modules/member-administration/standing.test.ts';
const WBH = 'apps/worker/src/billing/web-billing-handoffs.integration.test.ts';

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      `${LI} › rules 3 and 1: publish through a second admin; then the row never changes`,
      `${LD} › rule 1: a published row is 409 already_published; another state is illegal_state`,
      `${LR} › rule 1: the store refuses a published row with 409 already_published`,
    ],
  },
  2: {
    proof: [
      `${LI} › create, list and edit a draft; rule 2: 600 characters of short version, never 601`,
      `${LR} › rule 2 and the schema: 601 characters of short version, a bad version, no reason: 422`,
    ],
  },
  3: {
    proof: [
      `${LI} › rules 3 and 1: publish through a second admin; then the row never changes`,
      `${LI} › rule 3: the text's last editor may ask but not decide (the database's two-person rule)`,
      `${LR} › rule 3: files a legal.publish approval request and answers 202`,
      `${LR} › rule 3: without legal.publish 403; without a fresh step-up 403 reauth_required`,
    ],
  },
  4: {
    proof: [
      `${LI} › rule 4: Privacy is not published without counsel_review_ref`,
      `${LI} › rule 4: Terms is not published without counsel_review_ref either; no approval is asked`,
      `${LD} › rule 4: Terms, Privacy, Guidelines, biometric notice and offer terms need counsel_review_ref`,
      `${LDR} › a draft without a counsel reference cannot be published (ck_legal_counsel_ref)`,
    ],
    note: 'Guidelines and the biometric notice in the domain test; offer terms are refused first while offers.enabled is off (OD-01).',
  },
  5: {
    proof: [],
    open: 'GAP-MOD16-13 (the entity line and the DPO and NDPC wording; the NDPC registration also waits on GAP-MOD16-10). Owner: the project owner; date: set by the owner (coordinator, 21 Dec 2026).',
  },
  6: {
    proof: [
      `${LI} › rule 6: every locale exists or is marked fallback_to_en; pcm and fr need a native review`,
      `${LI} › rule 6: the native review of a pcm draft (MOD-16-API-01b, GAP-MOD16-18): recorded, voided by an edit, then published`,
      `${LD} › rule 6: every locale of the version exists; pcm and fr need a native review`,
      `${LR} › rule 6: records the review under content.review: 200, the new ETag, the reason audited`,
    ],
  },
  7: {
    proof: [
      `${LI} › rule 7: a material change is re-accepted from at least 14 days after publish`,
      `${LD} › rule 7: a material change is re-accepted from at least 14 days after publish`,
    ],
  },
  8: {
    proof: [
      `${LI} › rule 8: the member read carries the re-accept fields and a named version; the public version list (GAP-MOD16-03, -19)`,
      `${MSI} › re-acceptance (MOD-16-API-01b): the legal block, and POST /consents in the re-accept window only`,
      `${MSU} › legal block: blocking after effective_at or with none; a later grant clears it; read-only for any status`,
      `${STU} › the legal block carries the pending versions, and is empty when none is due`,
    ],
    note: 'The block on GET /v1/me/account-status (GAP-MOD16-02, -22); the blocking screen is MOD-16-MOB-01.',
  },
  9: {
    proof: [
      `${LI} › rule 9 and acceptance: a grant is a new ledger row; counts only, never a member row`,
      `${PCI} › rule 9: the history lists every row, newest first, paged; the member cannot change or delete one`,
      `${PCI} › rule 9: row-level security: a member reads only their own consent rows`,
      `${MSU} › POST /consents in the window: the pending version and the one in effect are both accepted, append-only`,
    ],
  },
  10: {
    proof: [
      `${PCI} › rule 10: a withdrawal writes a withdrawn row and opens one erase_sensitive request (source app) due privacy.sla_days.erase_sensitive days later`,
      `${PCI} › rule 10: a repeated switch writes nothing; a second withdrawal reuses the open request; a new grant keeps it`,
      `${PU} › a withdrawal writes a withdrawn row and opens one erasure due in the SLA days`,
      `${DJ} › sensitive.erase: the withdrawn kind's answers go, other kinds stay, and the request completes`,
    ],
  },
  11: {
    proof: [
      `${PXI} › rule 11: the request needs a re-authentication within 5 minutes (403 reauth_required)`,
      `${PXI} › rule 11: a second request the same day is 429 with the next allowed time; the next day is allowed`,
      `${D0197} › export.link_valid_days: bounded 1 to 7 days, in the privacy group`,
      `${MX} › exports.purge: an expired link loses its file; a 30-day-old row goes; a second run changes nothing`,
    ],
  },
  12: {
    proof: [
      `${MX} › rule 12: a member's archive: every file, opened by an independent reader; the other person only as a pseudonym`,
    ],
    note: "The exclusions (templates, risk scores) are a recommendation the lawyer review confirms (OD-10); the archive's layout is GAP-MOD16-41.",
  },
  13: {
    proof: [
      `${PDI} › rules 13–15: scheduled for day 14 with the method and the previous status; deletion_pending, profile hidden`,
      `${PDI} › rule 13: no re-auth is 403; a legacy window with no method is reauth_required; an e-mail code is recorded`,
      `${DU} › rule 13: the re-auth methods are the widened CHECK of 0196, email_code included`,
      `${DU} › rule 13: no window, or a legacy window with no method, is 403 reauth_required; nothing written`,
    ],
    note: 'The typed confirmation is the client’s (MOD-16-MOB-03); the API takes none.',
  },
  14: {
    proof: [
      `${PDI} › rule 14: every session is revoked as deletion and deny-listed; N20 is queued once with the date`,
      `${PDI} › rules 13–15: scheduled for day 14 with the method and the previous status; deletion_pending, profile hidden`,
      `${DU} › rule 14: in one transaction, scheduled with the method, sessions revoked, N20 queued; denied after the commit (P-1399)`,
    ],
  },
  15: {
    proof: [
      `${PDI} › rule 15: a second request is 409 deletion_state, also two at once (one row)`,
      `${PDI} › rules 13–15: scheduled for day 14 with the method and the previous status; deletion_pending, profile hidden`,
      `${D0196} › the CHECKs: admin_erase may be due earlier, every other source at +14 days; email_code is a method`,
    ],
  },
  16: {
    proof: [
      `${PDI} › rule 16: store_cancel_warned for an active or grace App Store subscription, not a cancelled one`,
      `${DU} › rule 16: the store warning is set only while a store subscription is live`,
      `${WBH} › MOD-16: an erasure cancels the web plan at its period end and marks the deletion`,
      `${BA} › MOD-16 erasure: the web plan is handed off for a cancel; none without one`,
    ],
  },
  17: {
    proof: [
      `${PDI} › rule 17: Keep restores the status and the profile, and the account signal names it; a profile hidden for another reason stays hidden`,
      `${PDI} › rule 17: Keep with nothing scheduled, or after execution, is 409 deletion_state`,
      `${SIN} › rule 26: banned and deletion_pending members sign in and are told the status`,
      `${ACC} › GET /v1/me: identity fields; deletion date only while deletion is pending`,
    ],
    note: "AS5 before home and Continue are the client's (MOD-16-MOB-03); the sign-in title cites MOD-03's rule 26.",
  },
  18: {
    proof: [
      `${ER} › rule 18: payment rows stay on the tombstone without their personal fields; the face fingerprint stays only when the deletion keeps it`,
      `${ER} › GAP-MOD16-62: the one-way face fingerprint stays only when the deletion keeps it (a ban); otherwise it goes with the template`,
      `${ER} › a due deletion: the tombstone, the rows, the objects; a held conversation, its match and the report stay`,
      `${ES} › the plain deletes never touch a kept, named or covered row`,
    ],
    note: 'A live ban sets keep_face_fingerprint on every account_deletions writer and an unban clears it (P-0797, which closed GAP-MOD16-62); the engine is proved here with the flag set.',
  },
  19: {
    proof: [
      `${ER} › a held member is skipped and counted; a deletion not yet due is left alone`,
      `${DJ} › sensitive.erase: a member under a legal hold keeps everything and the request stays open (rule 19)`,
      `${LH} › rules 19 and 27: placed pending at once and protecting; the requester cannot approve; a second admin makes it live; released on approval; each audit row written`,
      `${PEV} › a legal hold on the member keeps the file, counted as held`,
    ],
  },
  20: {
    proof: [
      `${LH} › rule 20: "Erase now" is refused while a placed hold covers the member`,
      `${PDI} › rule 20: a held member is refused 409 illegal_state, live or pending, and a hold placed after the request refuses the approval`,
      `${PDI} › erase now: requested, refused to the requester, approved by a second admin; the member is due now and both audit rows are written`,
      `${DU} › POST erase-now guards: 403 without users.erase, 403 reauth_required, 400 without a key, 422 without a reason; refusals passed on`,
    ],
  },
  21: {
    proof: [
      `${PRI} › rules 21 and 29: a logged request gets its PR ref and SLA due date; the address is masked for everyone; audited`,
      `${PRI} › rule 21: a rejection stores its reason; filters, refusals and permission`,
      `${PRI} › rule 21: Complete without a note and Reject without a reason are 422, and the request is left as it was`,
      `${PU} › the SLA is a whole number of days in bounds, else refused`,
    ],
  },
  22: {
    proof: [
      `${PRI} › rule 22 and GAP-MOD16-39: completion waits for identity; recording it releases the request’s held exports`,
      `${CRT} › P-0764, review of #742: a request from a member's own address still names no member (rule 22: an address is not an identity)`,
      `${REC} › the request must be a live rectify of the birth date, with identity (rule 22) and evidence (ruling B); the date plausible and new`,
    ],
  },
  23: {
    proof: [
      `${LI} › rule 23: publishing a cookies version sets site_settings.consent.policy_version`,
      `${LI} › rule 23: with no consent settings row a cookies version is not published (failed, retryable)`,
    ],
  },
  24: {
    proof: [
      `${CR} › rule 24, GPC: marketing stored off whatever was sent; analytics kept`,
      `${CR} › rule 24: a receipt: the choices, version, GPC and locale as sent, and nothing about the visitor`,
      `${CRR} › GPC from the body or from Sec-GPC: 1 reaches the store as gpc true; another header value does not`,
      `${CRR} › the log lines name no address and no user agent`,
    ],
  },
  25: {
    proof: [
      `${RET} › rule 25, biometrics: counts only; a withdrawal with no template at the vendor is completed`,
      `${PCI} › A36 Consents: counts equal v_current_consents, the member with state and masked history, never an answer, nothing audited`,
    ],
  },
  26: {
    proof: [
      `${CAT} › rule 26: every catalogued cron has five fields, and no destructive job runs on demand`,
      `${CAT} › retention.purge runs daily at 03:30 UTC (migration 0173, TRX-363) and never on demand`,
      `${PAU} › only an active job that allows it, never a destructive one`,
      `${PAI} › run now: filed for the worker, once at a time, never for a job that forbids it`,
    ],
  },
  27: {
    proof: [
      `${LH} › rules 19 and 27: placed pending at once and protecting; the requester cannot approve; a second admin makes it live; released on approval; each audit row written`,
      `${LH} › refusals: one hold per subject, a missing subject, a past review date, a short reason, no permission`,
      `${LH} › ruling 2: an expired placement keeps protecting, is listed as expired, and can be released only once expired`,
    ],
  },
  28: {
    proof: [
      `${REC} › rule 28: asked with evidence, approved by a second holder; the date changes, the request completes, both dates masked in the audit`,
      `${REC} › ruling A: privacy.rectify is required (403), with a reason and a valid date (422)`,
      `${REC} › the request must be a live rectify of the birth date, with identity (rule 22) and evidence (ruling B); the date plausible and new`,
      `${REC} › ruling C and D: a legal hold (pending or live) or an open age check blocks it, also when it appears before approval`,
    ],
  },
  29: {
    proof: [
      `${CRT} › P-0764: a data request whose topic names a kind opens one web-form privacy request, due by its SLA, naming no member`,
      `${PRI} › rules 21 and 29: a logged request gets its PR ref and SLA due date; the address is masked for everyone; audited`,
      `${CRT} › P-0764: other, an unknown topic, no topic, erase_sensitive (no member identity) and a spam-marked request stay new for the DPO`,
      `${D0223} › a second request for a submission is refused (23505); requests without one are not; the file runs twice`,
    ],
  },
  30: {
    proof: [
      `${PRI} › rule 30, ruling (b): completing erase_account schedules the deletion; a second request links to it`,
      `${PRI} › rule 30: an account still onboarding, already erased, or pending with no scheduled row is not scheduled (409)`,
      `${PDI} › erase now: requested, refused to the requester, approved by a second admin; the member is due now and both audit rows are written`,
    ],
  },
};

/** Plan §8: a test that requests each §4.1 endpoint, and the erasure and export runs. */
const GATE_ITEMS: Record<string, string[]> = {
  'GET /v1/legal/{kind}?locale': [
    `${MSU} › GET /legal/{kind} carries the re-accept fields and reads a named version (MOD-16-API-01)`,
  ],
  'GET /public/v1/legal/{kind}/versions (GAP-MOD16-03)': [
    `${MSU} › GET /public/v1/legal/{kind}/versions: no credential, newest first, the locale served, cached 60 s (GAP-MOD16-19)`,
  ],
  'GET /v1/me/consents': [
    `${PU} › GET /me/consents passes the page to the store and answers its read`,
  ],
  'PUT /v1/me/privacy/sensitive': [
    `${PU} › PUT /me/privacy/sensitive: the switches, the address and agent; nothing about them logged`,
  ],
  'POST and GET /v1/me/export': [
    `${PXI} › rule 11: 202 with the row, then GET shows it requested; never the storage key`,
  ],
  'POST /v1/me/deletion': [
    `${DU} › POST: 201 with the date; the idempotent replay answers the same and runs once`,
  ],
  'DELETE /v1/me/deletion': [
    `${DU} › DELETE: 204 for deletion_pending; nothing scheduled 409 deletion_state; suspended refused by the guard`,
  ],
  'POST /public/v1/consent-receipts': [
    `${CRR} › 204, no-store, and the store given the choice; no form token needed`,
  ],
  'GET /admin/v1/legal': [`${LR} › lists versions with filters under content.manage`],
  'POST /admin/v1/legal': [
    `${LR} › creates a draft: 201 with its ETag, the reason in the audit context`,
  ],
  'PATCH /admin/v1/legal/:id': [`${LR} › edits a draft with If-Match: 200 and the new ETag`],
  'GET /admin/v1/legal/:id/diff': [
    `${LI} › diff: against the previous published version by default, or a named one of the same kind`,
  ],
  'POST /admin/v1/legal/:id/publish': [
    `${LR} › rule 3: files a legal.publish approval request and answers 202`,
  ],
  'GET /admin/v1/legal/:id/acceptance': [`${LR} › privacy.requests or analytics.read: counts only`],
  'GET, POST and PATCH /admin/v1/privacy/requests': [
    `${PRI} › rules 21 and 29: a logged request gets its PR ref and SLA due date; the address is masked for everyone; audited`,
    `${PRI} › rule 22 and GAP-MOD16-39: completion waits for identity; recording it releases the request’s held exports`,
  ],
  'POST /admin/v1/privacy/requests/:id/complete and /reject': [
    `${PRI} › rule 21: a rejection stores its reason; filters, refusals and permission`,
    `${PRI} › rule 21: Complete without a note and Reject without a reason are 422, and the request is left as it was`,
  ],
  'GET /admin/v1/privacy/exports': [
    `${PXI} › A36: the list shows the export fields and the request reference, never the storage key; reads are not audited`,
  ],
  'GET /admin/v1/privacy/deletions': [
    `${PDI} › A36 Deletions: hold state for privacy.requests; the hold reference only with privacy.legal_holds (ruling Q7)`,
  ],
  'POST /admin/v1/privacy/deletions/:user_id/erase-now': [
    `${PDI} › erase now: requested, refused to the requester, approved by a second admin; the member is due now and both audit rows are written`,
  ],
  'GET /admin/v1/privacy/consents': [
    `${PCI} › A36 Consents: counts equal v_current_consents, the member with state and masked history, never an answer, nothing audited`,
  ],
  'GET /admin/v1/privacy/retention and /biometrics': [
    `${RET} › a privacy.requests holder reads both; anyone else is 403`,
  ],
  'GET, POST and PATCH /admin/v1/privacy/legal-holds': [
    `${LH} › rules 19 and 27: placed pending at once and protecting; the requester cannot approve; a second admin makes it live; released on approval; each audit row written`,
  ],
  // "on a seeded member": each run seeds its own synthetic member on the migrated database.
  'the erasure integration test on a seeded member': [
    `${ER} › a due deletion: the tombstone, the rows, the objects; a held conversation, its match and the report stay`,
  ],
  'the export integration test on a seeded member': [
    `${MX} › rule 12: a member's archive: every file, opened by an independent reader; the other person only as a pseudonym`,
  ],
};

/** Gate items with no build, carried under the exit gate's last line. */
const OPEN_ITEMS: Record<string, string> = {
  'POST /admin/v1/privacy/consents/export':
    'GAP-MOD16-30: the regulator export, owner-reserved (the owner and legal decide its content and format). Owner: the project owner; date: set by the owner (coordinator, 21 Dec 2026).',
};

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

const missing = async (proofs: readonly string[], label: string): Promise<string[]> => {
  const problems: string[] = [];
  for (const proof of proofs) {
    const [path, title] = proof.split(' › ');
    if (!path || !title || !(await testTitles(path)).has(title))
      problems.push(`${label}: ${proof}`);
  }
  return problems;
};

/** Whether a title names `rule`: "rule 9", "rules 2 and 13", "rules 13–15", "rule 24, GPC". */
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

const GAP_WITH_OWNER = /^GAP-MOD16-\d+\b.*Owner: .+; date: .+/;

describe("MOD-16's API gate: rules 1–30", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 30 }, (_, i) => i + 1),
    );
  });

  test('every rule is proven but rule 5, carried open with its gap, owner and date', () => {
    const unproven = Object.entries(GATE_RULES)
      .filter(([, row]) => row.proof.length === 0)
      .map(([rule]) => Number(rule));
    expect(unproven).toEqual([5]);
    for (const [rule, row] of Object.entries(GATE_RULES)) {
      // A row is either proven or open, never both.
      expect([rule, row.open === undefined]).toEqual([rule, row.proof.length > 0]);
      if (row.open !== undefined) expect(row.open).toMatch(GAP_WITH_OWNER);
    }
  });

  test('each proof is a plain, non-skipped test in the named file, and names its rule', async () => {
    const problems: string[] = [];
    for (const [rule, row] of Object.entries(GATE_RULES)) {
      if (row.proof.length === 0) continue;
      problems.push(...(await missing(row.proof, `rule ${rule}`)));
      // The exit gate: "a passing test that names the rule".
      if (!row.proof.some((proof) => namesRule(proof.split(' › ')[1] ?? '', Number(rule)))) {
        problems.push(`rule ${rule}: no proof's title names it`);
      }
    }
    expect(problems).toEqual([]);
  });

  test('each API gate item (plan §8) names plain tests that exist; the open ones name their gap, owner and date', async () => {
    const problems: string[] = [];
    for (const [item, proofs] of Object.entries(GATE_ITEMS)) {
      if (proofs.length === 0) problems.push(`${item}: no proof`);
      problems.push(...(await missing(proofs, item)));
    }
    for (const [item, open] of Object.entries(OPEN_ITEMS)) {
      if (!GAP_WITH_OWNER.test(open)) problems.push(`${item}: no gap, owner and date`);
      if (item in GATE_ITEMS) problems.push(`${item}: both proven and open`);
    }
    expect(problems).toEqual([]);
  });
});
