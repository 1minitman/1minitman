import { describe, expect, test } from 'bun:test';
import { createDatabase } from '@1minitman/db';
import { buildOpenApiDocument } from '../../app';
import { testAppDeps } from '../../platform/observability/test-support';
import { createAdminAccess } from './index';

/**
 * MOD-01 API gate item 3 ([ADM App. E], TRX-148): every admin write in the OpenAPI document is
 * mapped to the audit actions it writes, exactly.
 *
 * - `writes`: each set of `admin_audit_log.action` values one request can write, whole (the
 *   other sets are the conditional paths: a lockout, an anomaly, a refusal). `[]` writes none.
 * - `executes`: for an approval-gated write, the executor's verb. The request writes
 *   `<verb>.request`; the approval writes `approval.approve`, `<verb>`, `approval.execute`
 *   (or `approval.approve`, `approval.execute_fail`), all with the approval's id.
 * - `proof`: the tests that assert the row's sets with `toEqual` on the whole set (MOD-01's rows),
 *   as `file › title`; the title must be a plain `test(` in that file, not skipped. MOD-02's
 *   rows are mapped here only; their exact assertions are MOD-02's own gate (coordinator,
 *   9 Dec 2026), and MOD-11's and MOD-04's are their own. MOD-00's console rows name their proofs as MOD-01's
 *   do, as paths from this folder, and so do MOD-05's and MOD-06's (MOD-06-API-07) and MOD-10's
 *   (MOD-10-API-08a, -08b, -08c) and MOD-14's (MOD-14-API-03, MOD-14-API-04).
 */
interface Row {
  module:
    | 'MOD-00'
    | 'MOD-01'
    | 'MOD-02'
    | 'MOD-04'
    | 'MOD-05'
    | 'MOD-06'
    | 'MOD-07'
    | 'MOD-09'
    | 'MOD-10'
    | 'MOD-11'
    | 'MOD-12'
    | 'MOD-13'
    | 'MOD-14'
    | 'MOD-15'
    | 'MOD-16'
    | 'MOD-17'
    | 'MOD-18';
  writes: string[][];
  executes?: string;
  proof: string | string[];
}

const gated = (verb: string, proof: string, module: Row['module'] = 'MOD-01'): Row => ({
  module,
  writes: [[`${verb}.request`]],
  executes: verb,
  proof,
});
const mod02 = (...writes: string[][]): Row => ({
  module: 'MOD-02',
  writes,
  proof: "MOD-02's gate",
});
const mod04 = (...writes: string[][]): Row => ({
  module: 'MOD-04',
  writes,
  proof: "MOD-04's own tests (media-moderation/moderation.integration.test.ts)",
});
// MOD-12-API-09 (P-0584): A18 Groups; GAP-MOD12-22 names group.resume and group.member_remove.
const mod12 = (...writes: string[][]): Row => ({
  module: 'MOD-12',
  writes,
  proof: "MOD-12's own tests (groups/groups-admin.integration.test.ts)",
});
const mod09 = (...writes: string[][]): Row => ({
  module: 'MOD-09',
  writes,
  proof: "MOD-09's own tests (safety-cases/safety-cases.integration.test.ts)",
});
const P0490_PROOF = [
  "MOD-09's own tests (safety-cases/case-extras.integration.test.ts)",
  "MOD-09's own tests (safety-cases/age-check.integration.test.ts)",
];
/** MOD-15 A28 (MOD-15-API-02): one audit action per write; a refusal writes none. */
const mod15 = (action: string, proof = 'cms/cms.integration.test.ts'): Row => ({
  module: 'MOD-15',
  writes: [[action], []],
  proof: `MOD-15's own tests (${proof})`,
});
/**
 * The writes of a content resource: create, edit, the workflow steps, a native review (a table
 * with a locale), restore. The A29 collections (P-0854) prove theirs in their own test.
 */
const cmsResource = (
  path: string,
  noun: 'page' | 'block' | 'faq' | 'press' | 'article' | 'story' | 'job' | 'investor_document',
  options: { localised?: boolean; proof?: string } = {},
) => ({
  [`POST /admin/v1${path}`]: mod15(`cms.${noun}.create`, options.proof),
  [`PATCH /admin/v1${path}/{id}`]: mod15(`cms.${noun}.update`, options.proof),
  ...Object.fromEntries(
    ['submit', 'approve', 'return', 'publish', 'schedule', 'unpublish', 'archive'].map((step) => [
      `POST /admin/v1${path}/{id}/${step}`,
      mod15(`cms.${noun}.${step}`, options.proof),
    ]),
  ),
  ...(options.localised === false
    ? {}
    : {
        [`POST /admin/v1${path}/{id}/native-review`]: mod15(
          `cms.${noun}.native_review`,
          options.proof,
        ),
      }),
  [`POST /admin/v1${path}/{id}/revisions/{rev}/restore`]: mod15(
    `cms.${noun}.restore`,
    options.proof,
  ),
});
/** MOD-15-API-06a (P-0854): the A29 collections' proofs. */
const A29_COLLECTIONS = 'cms/collections.integration.test.ts';
/** MOD-15-API-06b (P-0855): stories, careers and investors' proofs. */
const A29_STORIES = 'cms/stories-careers-investors.integration.test.ts';
// MOD-05-API-04's proofs: its member-action tests, which read each action's audit rows.
const MEMBER_ACTIONS = '../member-administration/member-actions.integration.test.ts';
// MOD-05-API-06's proofs: the ban tests, which read the request and the executed action's rows.
const BANS = '../member-administration/bans.integration.test.ts';
const mod05 = (proof: string, ...writes: string[][]): Row => ({ module: 'MOD-05', writes, proof });
// MOD-05-API-05's proofs: its sanction tests, which read each write's audit rows.
const SANCTIONS = '../member-administration/sanctions.integration.test.ts';
const DESK = '../meetups/escalations.integration.test.ts';
const A18 = '../meetups/admin-events.integration.test.ts';
const A35 = '../research/research.integration.test.ts';
/** MOD-18-API-06 (P-0954): A35 research, each write proven by its test in the research IT. */
const mod18a35 = (title: string, ...writes: string[][]): Row => ({
  module: 'MOD-18',
  writes,
  proof: `${A35} › ${title}`,
});
const A34 = '../analytics-reports/reports.integration.test.ts';
/** MOD-18-API-05 (P-0955): A34 saved reports and schedules, proven in their IT. */
const mod18a34 = (title: string, ...writes: string[][]): Row => ({
  module: 'MOD-18',
  writes,
  proof: `${A34} › ${title}`,
});
const mod13 = (title: string, ...writes: string[][]): Row => ({
  module: 'MOD-13',
  writes,
  proof: `${DESK} › ${title}`,
});
const mod13a18 = (title: string, ...writes: string[][]): Row => ({
  module: 'MOD-13',
  writes,
  proof: `${A18} › ${title}`,
});
const catalogue = (resource: string, ...more: string[][]) => ({
  create: mod02([`catalogue.${resource}.create`]),
  patch: mod02([`catalogue.${resource}.update`], [`catalogue.${resource}.deactivate`], ...more),
});

/**
 * The titles of a file's plain `test(...)` calls: not `test.skip`, `.todo`, `.if` or `.each`, and
 * not a title that merely contains the name. (Files gate their database tests with
 * `describe.skipIf(!url)`; CI sets the URL.)
 */
const testTitles = async (file: string): Promise<Set<string>> => {
  const source = Bun.file(new URL(`./${file}`, import.meta.url).pathname);
  if (!(await source.exists())) return new Set();
  const text = await source.text();
  const titles = new Set<string>();
  for (const m of text.matchAll(/(?<![.\w])test\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1\s*,/g)) {
    titles.add(m[2]!.replace(/\\(.)/g, '$1'));
  }
  return titles;
};

const BADGE = '../verification/admin-review.integration.test.ts › ';
const LEGAL_PROOF = "MOD-16's own tests (legal-documents/legal-admin.integration.test.ts)";
const ERASE_NOW_PROOF =
  "MOD-16's own tests (privacy/privacy-deletions.integration.test.ts › erase now: requested, refused to the requester, approved by a second admin; the member is due now and both audit rows are written)";
const LEGAL_HOLDS_PROOF =
  "MOD-16's own tests (privacy/privacy-legal-holds.integration.test.ts › placed pending at once, approved live by a second admin, released on approval; each audit row written)";
const PRIVACY_REQUESTS_PROOF = "MOD-16's own tests (privacy/privacy-requests.integration.test.ts)";
const PRIVACY_EXPORTS_PROOF = "MOD-16's own tests (privacy/privacy-exports.integration.test.ts)";
const PRIVACY_EVIDENCE_PROOF = "MOD-16's own tests (privacy/privacy-evidence.integration.test.ts)";
const mod06 = (proof: string[], ...writes: string[][]): Row => ({
  module: 'MOD-06',
  writes,
  proof: proof.map((title) => `${BADGE}${title}`),
});

const CONSOLE_READ =
  "../console/console.test.ts › notifications: read one, read all, and another admin's id is an unknown id";
const MEMBER_EXPORT =
  '../member-administration/member-directory.integration.test.ts › export request: 202 and member.export.request; approved, one A09 members export queued with the ids; a retry of the approval queues no second';
const MEMBER_REVEAL =
  '../member-administration/member-admin.integration.test.ts › the audit row names the fields only, never a value (rule 3)';
const M360 = '../member-administration/member-360.integration.test.ts';
const M360B = '../member-administration/member-360-03b.integration.test.ts';
const CONSOLE_VIEWS =
  '../console/console.test.ts › saved views: create, list, change with If-Match, delete; each write audited';

const BILLING = '../billing/admin-billing.integration.test.ts › ';
const AUDIT_CONTRACT: Record<string, Row> = {
  // MOD-10 A22 (MOD-10-API-10a, TRX-311): deferred, so publishing is refused and writes nothing.
  'POST /admin/v1/offers/{id}/publish': {
    module: 'MOD-10',
    writes: [[]],
    proof: `${BILLING}A22: offers are read-only; publishing is 409 offers_disabled and writes nothing`,
  },
  // MOD-10 A21 changes (MOD-10-API-10c, P-0528, TRX-311): approval-gated (plans.manage).
  'POST /admin/v1/prices': gated(
    'billing.price.create',
    `${BILLING}rule 17: A21 price change: approved by a second admin, one new version with the current store id; a retry writes nothing`,
    'MOD-10',
  ),
  'POST /admin/v1/prices/{id}/close': gated(
    'billing.price.close',
    `${BILLING}rule 17: A21 price change: approved by a second admin, one new version with the current store id; a retry writes nothing`,
    'MOD-10',
  ),
  'PUT /admin/v1/entitlements/matrix': gated(
    'billing.matrix.update',
    `${BILLING}A21 matrix: approved, the cell changes and the version rises; read-only cells are 422 listing them; a retry writes nothing`,
    'MOD-10',
  ),
  // MOD-10 exports (MOD-10-API-10d, P-0529, TRX-311): A19's is approval-gated (billing.export);
  // A23's daily totals are queued at once under a reason.
  'POST /admin/v1/billing/exports': gated(
    'billing.export',
    `${BILLING}A19 export: asked for approval, queued for the requester once a second holder approves; a retry files nothing more`,
    'MOD-10',
  ),
  'POST /admin/v1/reports/revenue/exports': {
    module: 'MOD-10',
    writes: [['billing.revenue.export']],
    proof: `${BILLING}A23 export: daily totals queued at once under a reason, audited; analytics.export only`,
  },
  // MOD-10 A19 writes (MOD-10-API-10b, P-0524, TRX-311): each one audit action with the reason.
  'POST /admin/v1/billing/webhooks/{id}/replay': {
    module: 'MOD-10',
    writes: [['billing.webhook.replay']],
    proof: `${BILLING}A19 replay: a failed signed event goes back to received, audited; any other is 409 and unchanged`,
  },
  'POST /admin/v1/billing/drift/{user_id}/resync': {
    module: 'MOD-10',
    writes: [['billing.drift.resync']],
    proof: `${BILLING}A19 resync: the role is recomputed and one store re-read recorded per request; no purchase keeps the role`,
  },
  'POST /admin/v1/billing/reconciliation/items/{id}/explain': {
    module: 'MOD-10',
    writes: [['billing.reconciliation.explain']],
    proof: `${BILLING}A19 explain: an open difference is explained with its note once; billing.reconcile is required`,
  },
  // P-0875 (TRX-650; GAP-MOD10-03): A19's actions on a web subscription, each one audited hand-off
  // to billing.sync; a refusal (409) writes none.
  ...Object.fromEntries(
    (
      [
        [
          'cancel',
          'cancel: a 202 hand-off for billing.sync, audited; the same plan again is pending (409)',
        ],
        [
          'resume',
          'resume (Q4): undoes a cancel before the period ends; nothing to undo, or ended, is 409',
        ],
        [
          'pause',
          'pause and unpause (Q3): an admin’s pause only; a suspension’s pause is MOD-05’s',
        ],
        [
          'unpause',
          'pause and unpause (Q3): an admin’s pause only; a suspension’s pause is MOD-05’s',
        ],
        [
          'change',
          'change (Q2): a downgrade at the period end; an upgrade or the same plan is 409',
        ],
      ] as const
    ).map(([action, title]) => [
      `POST /admin/v1/billing/subscriptions/{id}/${action}`,
      {
        module: 'MOD-10',
        writes: [[`billing.subscription.${action}`], []],
        proof: `../billing/subscription-actions.integration.test.ts › ${title}`,
      } satisfies Row,
    ]),
  ),
  // P-0876 (TRX-651): A23's payouts import; a refused file writes none.
  'POST /admin/v1/billing/payouts/import': {
    module: 'MOD-10',
    writes: [['billing.payouts.import']],
    proof: `${BILLING}A23 payouts import: all rows or none; a payout again may change only status, arrival and fees; billing.payouts.import is required`,
  },
  // MOD-14-API-03 (P-0546): the support inbox (ADM A27's events; no reason, no approval).
  'POST /admin/v1/support/tickets/{id}/messages': {
    module: 'MOD-14',
    writes: [['support.reply']],
    proof:
      '../support/admin-support.integration.test.ts › a reply: the agent’s display name, first response and pending member, audited, the member told',
  },
  'POST /admin/v1/support/tickets/{id}/notes': {
    module: 'MOD-14',
    writes: [['support.note']],
    proof:
      '../support/admin-support.integration.test.ts › a note: audited, and never on the member’s side',
  },
  'PATCH /admin/v1/support/tickets/{id}': {
    module: 'MOD-14',
    writes: [
      [],
      ['support.assign'],
      ['support.assign', 'support.status.update'],
      ['support.status.update'],
    ],
    proof:
      '../support/admin-support.integration.test.ts › patch: status, priority, topic and assignee with If-Match, each audited; no change writes nothing',
  },
  'POST /admin/v1/support/tickets/{id}/merge': {
    module: 'MOD-14',
    writes: [['support.merge']],
    proof:
      '../support/admin-support.integration.test.ts › merge: the same member only, never into itself; the source closes',
  },
  // P-1323 (GAP-MOD14-43): [ADM A27] "Create ticket from feedback".
  'POST /admin/v1/feedback/{id}/ticket': {
    module: 'MOD-14',
    writes: [['support.ticket_from_feedback']],
    proof:
      '../help-admin/help-admin.integration.test.ts › P-1323 (GAP-MOD14-43): a ticket from feedback is a feedback-channel ticket for its member, with the text as the first message; once per row, in scope, never for a gone member; audited',
  },
  'POST /admin/v1/support/tickets/{id}/escalate': {
    module: 'MOD-14',
    writes: [[], ['support.escalate']],
    proof:
      '../support/admin-support.integration.test.ts › escalate: the default port answers 503 and writes nothing; a wired port’s case is audited',
  },
  // MOD-10-API-08a (P-0519): an admin refund waits for a second admin (rule 14).
  'POST /admin/v1/billing/refunds': gated(
    'billing.refund.create',
    '../billing/refunds.integration.test.ts › an admin refund: asked, approved by another admin, requested once; the worker does the rest',
    'MOD-10',
  ),
  // P-0939 (TRX-714): a failed refund's retry waits for a second admin, as a new refund does.
  'POST /admin/v1/billing/refunds/{id}/retry': gated(
    'billing.refund.retry',
    '../billing/refunds.integration.test.ts › P-0939 retry: a failed refund goes back to pending under a new approval by another admin, its history kept, asked of the provider again',
    'MOD-10',
  ),
  // MOD-10-API-08b (P-0520): a dispute decision, with a reason (`billing.disputes`), once.
  'POST /admin/v1/billing/disputes/{id}/accept': {
    module: 'MOD-10',
    writes: [['billing.dispute.accept']],
    proof:
      '../billing/disputes.integration.test.ts › an accept: recorded once with its audit row and hand-off; a second decision answers 409',
  },
  'POST /admin/v1/billing/disputes/{id}/submit': {
    module: 'MOD-10',
    writes: [['billing.dispute.submit']],
    proof:
      '../billing/disputes.integration.test.ts › a decline: recorded with the comment for Flutterwave, its audit row and hand-off',
  },
  // MOD-10-API-08c (P-0525): the evidence pack, built with a reason; its facts stay out of the row.
  'POST /admin/v1/billing/disputes/{id}/evidence-pack': {
    module: 'MOD-10',
    writes: [['billing.dispute.evidence_build']],
    proof:
      '../billing/disputes.integration.test.ts › the evidence pack: seven sections from what we hold, facts and counts only; rebuilt until decided',
  },
  // MOD-14-API-04 (P-0572): help centre, support macros (`support.macro.*`, apart from MOD-09's
  // `macro.*`); every write with a reason; a refusal or a change to nothing writes nothing.
  'POST /admin/v1/help/categories': {
    module: 'MOD-14',
    writes: [['help.category.create']],
    proof:
      '../help-admin/help-admin.integration.test.ts › categories: create, change with the row ETag, a key in use is 409; each write audited',
  },
  'PATCH /admin/v1/help/categories/{id}': {
    module: 'MOD-14',
    writes: [[], ['help.category.update']],
    proof:
      '../help-admin/help-admin.integration.test.ts › categories: create, change with the row ETag, a key in use is 409; each write audited',
  },
  'POST /admin/v1/help/articles': {
    module: 'MOD-14',
    writes: [['help.article.create']],
    proof:
      '../help-admin/help-admin.integration.test.ts › an article from draft to published: submit, approve (last_reviewed_at), publish writes the live revision members read; each step audited',
  },
  'PATCH /admin/v1/help/articles/{id}': {
    module: 'MOD-14',
    writes: [[], ['help.article.update']],
    proof:
      '../help-admin/help-admin.integration.test.ts › an edit of a published article: back to draft with a new version, the live revision still served; archive takes it offline',
  },
  'POST /admin/v1/help/articles/{id}/submit': {
    module: 'MOD-14',
    writes: [['help.article.submit']],
    proof:
      '../help-admin/help-admin.integration.test.ts › an article from draft to published: submit, approve (last_reviewed_at), publish writes the live revision members read; each step audited',
  },
  'POST /admin/v1/help/articles/{id}/native-review': {
    module: 'MOD-14',
    writes: [['help.article.native_review']],
    proof:
      '../help-admin/help-admin.integration.test.ts › pcm needs a native review: approve without it is 409, after it OK; en has none',
  },
  'POST /admin/v1/help/articles/{id}/approve': {
    module: 'MOD-14',
    writes: [['help.article.approve']],
    proof: [
      '../help-admin/help-admin.integration.test.ts › an article from draft to published: submit, approve (last_reviewed_at), publish writes the live revision members read; each step audited',
      '../help-admin/help-admin.integration.test.ts › the two-person rule: the last editor cannot approve or publish (403)',
      '../help-admin/help-admin.integration.test.ts › a safety article: approve without content.review_safety is 403, with it OK',
    ],
  },
  'POST /admin/v1/help/articles/{id}/publish': {
    module: 'MOD-14',
    writes: [['help.article.publish']],
    proof: [
      '../help-admin/help-admin.integration.test.ts › an article from draft to published: submit, approve (last_reviewed_at), publish writes the live revision members read; each step audited',
      '../help-admin/help-admin.integration.test.ts › the two-person rule: the last editor cannot approve or publish (403)',
    ],
  },
  'POST /admin/v1/help/articles/{id}/archive': {
    module: 'MOD-14',
    writes: [['help.article.archive']],
    proof:
      '../help-admin/help-admin.integration.test.ts › an edit of a published article: back to draft with a new version, the live revision still served; archive takes it offline',
  },
  'POST /admin/v1/support/macros': {
    module: 'MOD-14',
    writes: [['support.macro.create']],
    proof:
      '../help-admin/help-admin.integration.test.ts › support macros: create, change and delete with {nickname}; a name in use is 409; safety macros never seen',
  },
  'PATCH /admin/v1/support/macros/{id}': {
    module: 'MOD-14',
    writes: [[], ['support.macro.update']],
    proof:
      '../help-admin/help-admin.integration.test.ts › support macros: create, change and delete with {nickname}; a name in use is 409; safety macros never seen',
  },
  'DELETE /admin/v1/support/macros/{id}': {
    module: 'MOD-14',
    writes: [['support.macro.delete']],
    proof:
      '../help-admin/help-admin.integration.test.ts › support macros: create, change and delete with {nickname}; a name in use is 409; safety macros never seen',
  },
  // A02 · authentication and own account.
  'POST /admin/v1/auth/password': {
    module: 'MOD-01',
    writes: [[], ['admin.lockout.start']],
    proof:
      'sign-in.test.ts › ten failures lock the account for this address, even for the right password (rule 10)',
  },
  'POST /admin/v1/auth/mfa/totp': {
    module: 'MOD-01',
    writes: [['admin.session.create']],
    proof:
      'sign-in.test.ts › password, then TOTP: a session that reads GET /me; attempts and audit written (rules 9, 12)',
  },
  'POST /admin/v1/auth/mfa/webauthn/options': {
    module: 'MOD-01',
    writes: [[]],
    proof:
      'sign-in.test.ts › add a passkey, then sign in with it: audited, counter stored, offered as a factor',
  },
  'POST /admin/v1/auth/mfa/webauthn/verify': {
    module: 'MOD-01',
    // A sign-count that does not go up raises an alert and refuses: no session (TRX-121 (6)).
    writes: [['admin.session.create'], ['security.alert.create']],
    proof: [
      'sign-in.test.ts › add a passkey, then sign in with it: audited, counter stored, offered as a factor',
      'sign-in.test.ts › a counter that did not go up refuses and raises passkey_anomaly',
    ],
  },
  'POST /admin/v1/auth/recovery-code': {
    module: 'MOD-01',
    writes: [['admin.recovery_code.use']],
    proof: 'sign-in.test.ts › a recovery code signs in once, for factor enrolment only (rule 15)',
  },
  'POST /admin/v1/auth/sign-out': {
    module: 'MOD-01',
    writes: [['admin.session.sign_out']],
    proof: 'sign-in.test.ts › sign-out revokes the session and clears the cookie',
  },
  'POST /admin/v1/invites/{token}/accept': {
    module: 'MOD-01',
    writes: [['admin.invite.accept']],
    proof: 'sign-in.test.ts › invite → password → app code: active; the token works once (rule 16)',
  },
  'POST /admin/v1/me/password': {
    module: 'MOD-01',
    writes: [['admin.password.set']],
    proof: 'sign-in.test.ts › invite → password → app code: active; the token works once (rule 16)',
  },
  // GAP-MOD01-17 (e): the unconfirmed secret's creation is audited on its own.
  'POST /admin/v1/me/mfa/totp/start': {
    module: 'MOD-01',
    writes: [['admin.mfa.enrol_start']],
    proof: 'sign-in.test.ts › invite → password → app code: active; the token works once (rule 16)',
  },
  'POST /admin/v1/me/mfa/totp/confirm': {
    module: 'MOD-01',
    writes: [['admin.mfa.enrol']],
    proof: 'sign-in.test.ts › invite → password → app code: active; the token works once (rule 16)',
  },
  'POST /admin/v1/me/mfa/webauthn/register/options': {
    module: 'MOD-01',
    writes: [[]],
    proof:
      'sign-in.test.ts › step-up with a passkey: options, then the assertion opens the window once',
  },
  'POST /admin/v1/me/mfa/webauthn/register/verify': {
    module: 'MOD-01',
    writes: [['admin.mfa.enrol']],
    proof:
      'sign-in.test.ts › step-up with a passkey: options, then the assertion opens the window once',
  },
  'DELETE /admin/v1/me/mfa/{factor_id}': {
    module: 'MOD-01',
    writes: [['admin.mfa.remove']],
    proof: 'sign-in.test.ts › the last factor cannot be removed; another one can (rule 14)',
  },
  'POST /admin/v1/me/recovery-codes/regenerate': {
    module: 'MOD-01',
    writes: [['admin.recovery_codes.issue']],
    proof: 'sign-in.test.ts › invite → password → app code: active; the token works once (rule 16)',
  },

  // A03 · step-up, sessions, devices, break-glass, alerts.
  'POST /admin/v1/auth/step-up/webauthn/options': {
    module: 'MOD-01',
    writes: [[]],
    proof:
      'sign-in.test.ts › step-up with a passkey: options, then the assertion opens the window once',
  },
  'POST /admin/v1/auth/step-up': {
    module: 'MOD-01',
    writes: [['admin.stepup.success'], ['admin.stepup.fail']],
    proof:
      'sign-in.test.ts › step-up: a wrong code counts, a right one opens the window, a password never does',
  },
  'POST /admin/v1/auth/keep-alive': {
    module: 'MOD-01',
    writes: [[]],
    proof:
      'sign-in.test.ts › keep-alive moves the idle expiry, never past the absolute end (rule 18)',
  },
  'DELETE /admin/v1/me/sessions/{session_id}': {
    module: 'MOD-01',
    writes: [['admin.session.revoke']],
    proof:
      'sign-in.test.ts › own sessions: listed, one ended, an ended one 409, another admin 404, current clears the cookie',
  },
  'POST /admin/v1/me/sessions/revoke-others': {
    module: 'MOD-01',
    writes: [['admin.sessions.revoke_all']],
    proof:
      'sign-in.test.ts › end my other sessions: all but this one, no step-up, a key, one audit entry (TRX-113)',
  },
  'DELETE /admin/v1/admin-sessions/{session_id}': {
    module: 'MOD-01',
    writes: [['admin.session.revoke']],
    proof:
      'sign-in.test.ts › end one: a reason and a key; refused on its next request; 409 and 404',
  },
  'POST /admin/v1/admin-sessions/revoke-all': {
    module: 'MOD-01',
    writes: [['admin.sessions.revoke_all']],
    proof: 'sign-in.test.ts › end all of an admin: counted once, the replay answers the same',
  },
  'POST /admin/v1/admin-devices': gated(
    'admin.device.register',
    'admin-devices.test.ts › registration: step-up, own confirmed passkey, then a pending row with its request',
  ),
  'POST /admin/v1/admin-devices/{device_id}/revoke': {
    module: 'MOD-01',
    writes: [['admin.device.revoke']],
    proof:
      'admin-devices.test.ts › revocation: at once, by the owner or a manager, only of an active device',
  },
  'POST /admin/v1/break-glass/activate': gated(
    'breakglass.activate',
    'break-glass.test.ts › activation is approved by a second super admin: 4 hours, everyone told',
  ),
  // TRX-123 (3): the close opens a review incident in the same transaction.
  'POST /admin/v1/break-glass/close': {
    module: 'MOD-01',
    writes: [['breakglass.close', 'security.incident.create']],
    proof:
      'break-glass.test.ts › the break-glass session closes itself: everything ends, an incident opens',
  },
  // TRX-121 (7), (8).
  'POST /admin/v1/security-alerts/{alert_id}/respond': {
    module: 'MOD-01',
    writes: [['security.alert.ack'], ['security.alert.ack', 'security.incident.create']],
    proof:
      'security-alerts.test.ts › "This wasn\'t me" locks, requires a new password, ends every session and opens an incident',
  },

  // A05 · roles and grants (all through approval).
  'POST /admin/v1/roles': gated(
    'role.create',
    'rbac.test.ts › each write route audits exactly its request; its approval, exactly approve, change, execute',
  ),
  'PATCH /admin/v1/roles/{role_id}': gated(
    'role.update',
    'rbac.test.ts › each write route audits exactly its request; its approval, exactly approve, change, execute',
  ),
  'PUT /admin/v1/roles/{role_id}/permissions': gated(
    'role.permissions.set',
    'rbac.test.ts › each write route audits exactly its request; its approval, exactly approve, change, execute',
  ),
  'POST /admin/v1/roles/{role_id}/clone': gated(
    'role.clone',
    'rbac.test.ts › each write route audits exactly its request; its approval, exactly approve, change, execute',
  ),
  'POST /admin/v1/roles/{role_id}/retire': gated(
    'role.retire',
    'rbac.test.ts › each write route audits exactly its request; its approval, exactly approve, change, execute',
  ),
  'POST /admin/v1/roles/{role_id}/restore': gated(
    'role.restore',
    'rbac.test.ts › each write route audits exactly its request; its approval, exactly approve, change, execute',
  ),
  'POST /admin/v1/grants': gated(
    'grant.create',
    'rbac.test.ts › each write route audits exactly its request; its approval, exactly approve, change, execute',
  ),
  'POST /admin/v1/grants/{grant_id}/revoke': gated(
    'grant.revoke',
    'rbac.test.ts › each write route audits exactly its request; its approval, exactly approve, change, execute',
  ),
  'POST /admin/v1/grants/{grant_id}/extend': gated(
    'grant.extend',
    'rbac.test.ts › each write route audits exactly its request; its approval, exactly approve, change, execute',
  ),

  // A06 · approvals. `{verb}` is the approval's own action; a device request's executor adds
  // its own row when the request is rejected or cancelled (TRX-122).
  'POST /admin/v1/approvals/{approval_id}/approve': {
    module: 'MOD-01',
    writes: [
      ['approval.approve', 'approval.execute', '{verb}'],
      ['approval.approve', 'approval.execute_fail'],
    ],
    proof:
      'approvals.test.ts › rule 35: approval executes once, in one transaction, with every audit row',
  },
  'POST /admin/v1/approvals/{approval_id}/reject': {
    module: 'MOD-01',
    writes: [['approval.reject'], ['admin.device.reject', 'approval.reject']],
    proof: [
      'approvals.test.ts › approve, reject and cancel over the routes, with their guards',
      'admin-devices.test.ts › rejection and cancellation close the row and free the passkey',
    ],
  },
  'POST /admin/v1/approvals/{approval_id}/cancel': {
    module: 'MOD-01',
    writes: [['approval.cancel'], ['admin.device.cancel', 'approval.cancel']],
    proof: [
      'approvals.test.ts › approve, reject and cancel over the routes, with their guards',
      'admin-devices.test.ts › rejection and cancellation close the row and free the passkey',
    ],
  },

  // A07 · audit and exports.
  'POST /admin/v1/audit/exports': {
    module: 'MOD-01',
    writes: [['audit.export']],
    proof:
      'audit-log.test.ts › needs step-up; queues one row with hashes always on; audited once; replays by key',
  },
  'POST /admin/v1/audit/chain-runs': {
    module: 'MOD-01',
    writes: [['audit.chain.verify_request']],
    proof:
      'audit-log.test.ts › needs audit.verify_chain; files one request with the range; audited once; one waits at a time',
  },
  'POST /admin/v1/matrix/exports': {
    module: 'MOD-01',
    writes: [['role.matrix.export']],
    proof:
      'audit-log.test.ts › matrix export (GAP-MOD01-42): step-up, one A05 row, role.matrix.export once, replays',
  },
  'POST /admin/v1/exports/{id}/download-link': {
    module: 'MOD-01',
    // One action per page of the export: A07's audit log, A05's permission matrix (P-0538); A19
    // billing and A23 revenue (P-0529).
    writes: [
      ['audit.export.download'],
      ['role.matrix.export.download'],
      ['billing.export.download'],
      ['revenue.export.download'],
    ],
    proof: [
      'exports.test.ts › the link: a GET of the file, for admin.export_link_ttl_minutes and never past the file, counted and audited on every call (P-1043)',
      'exports.test.ts › the link to a permission matrix export (A05): counted and audited role.matrix.export.download',
      'exports.test.ts › the link to a billing (A19) or revenue (A23) export: audited by its page, under its own permission',
    ],
  },

  // A08 · admins (approval, except a plain unlock).
  'POST /admin/v1/admins/invite': gated(
    'admin.invite',
    'admin-management.test.ts › an approved invite makes an invited admin with its grants and a sealed N37 row',
  ),
  'POST /admin/v1/admins/{admin_id}/resend-invite': gated(
    'admin.invite.resend',
    'admin-management.test.ts › resend rotates the token of an invited admin only',
  ),
  'PATCH /admin/v1/admins/{admin_id}': gated(
    'admin.update',
    'admin-management.test.ts › names change through approval',
  ),
  'POST /admin/v1/admins/{admin_id}/suspend': gated(
    'admin.suspend',
    'admin-management.test.ts › suspend ends sessions and tells the tabs; reactivate only from suspended',
  ),
  'POST /admin/v1/admins/{admin_id}/reactivate': gated(
    'admin.reactivate',
    'admin-management.test.ts › suspend ends sessions and tells the tabs; reactivate only from suspended',
  ),
  // On execution also `admin.queue.reassign` per queue moved, `approval.cancel` per own pending
  // request and `approval.reassign` per request naming the leaver (rule 41, TRX-120, TRX-148).
  'POST /admin/v1/admins/{admin_id}/deactivate': gated(
    'admin.deactivate',
    'admin-management.test.ts › deactivate revokes everything, moves the work and cancels their requests (rule 41)',
  ),
  'POST /admin/v1/admins/{admin_id}/reset-mfa': gated(
    'admin.mfa.reset',
    'admin-management.test.ts › only a super admin other than the requester decides it',
  ),
  // At once, or through approval while a security incident is open (rule 23, TRX-120).
  'POST /admin/v1/admins/{admin_id}/unlock': {
    module: 'MOD-01',
    writes: [['admin.unlock'], ['admin.unlock.request']],
    executes: 'admin.unlock',
    proof:
      'admin-management.test.ts › unlock: at once without an open incident, through approval with one (rule 44)',
  },

  // MOD-02 catalogues (MOD-02-API-07, TRX-130): a deactivation is its own verb.
  ...Object.fromEntries(
    (
      [
        ['effects', catalogue('message_effect')],
        ['industries', catalogue('industry')],
        ['languages', catalogue('language', ['language.app_locale.update.request'])],
        ['options', catalogue('option')],
        ['prompts', catalogue('prompt')],
        ['vibes', catalogue('vibe_tag')],
      ] as const
    ).flatMap(([path, rows]) => [
      [`POST /admin/v1/catalogues/${path}`, rows.create],
      [`PATCH /admin/v1/catalogues/${path}/{id}`, rows.patch],
    ]),
  ),
  'POST /admin/v1/catalogues/report-reasons': gated(
    'report_reason.create',
    "MOD-02's gate",
    'MOD-02',
  ),
  'PATCH /admin/v1/catalogues/report-reasons/{id}': mod02(
    ['catalogue.report_reason.update'],
    ['catalogue.report_reason.deactivate'],
    ['report_reason.update.request'],
  ),

  // MOD-02 config (MOD-02-API-05, TRX-133).
  'POST /admin/v1/config/flags': gated('config.flag.create', "MOD-02's gate", 'MOD-02'),
  'PATCH /admin/v1/config/flags/{key}': mod02(['config.flag.update.request'], ['config.flag.kill']),
  'PUT /admin/v1/config/flags/{key}/overrides/{user_id}': mod02(['config.flag_override.set']),
  'DELETE /admin/v1/config/flags/{key}/overrides/{user_id}': mod02(['config.flag_override.delete']),
  'POST /admin/v1/config/app-versions': mod02(['config.app_version.create']),
  'POST /admin/v1/config/maintenance': gated('config.maintenance.start', "MOD-02's gate", 'MOD-02'),
  'POST /admin/v1/config/maintenance/{id}/cancel': mod02(['config.maintenance.cancel']),
  // `config.remote.update`, or `config.remote.update.<permission>` for a key with its own (rule 6).
  'PUT /admin/v1/config/remote/{key}': mod02(['config.remote.update.request']),
  // MOD-02 platform (MOD-02-API-06, TRX-136): six approval-gated changes; a job run or retry is a
  // request row the worker carries out, audited when asked.
  'PATCH /admin/v1/security/rate-limits/{key}': gated(
    'security.rate_limit.update',
    "MOD-02's gate",
    'MOD-02',
  ),
  'POST /admin/v1/config/markets/countries': gated(
    'config.market.country.create',
    "MOD-02's gate",
    'MOD-02',
  ),
  'PATCH /admin/v1/config/markets/countries/{iso2}': gated(
    'config.market.country.update',
    "MOD-02's gate",
    'MOD-02',
  ),
  'POST /admin/v1/config/markets/cities': gated(
    'config.market.city.create',
    "MOD-02's gate",
    'MOD-02',
  ),
  'PATCH /admin/v1/config/markets/cities/{id}': gated(
    'config.market.city.update',
    "MOD-02's gate",
    'MOD-02',
  ),
  // The languages of `/config/markets` (MOD-02-API-06-followup-languages, GAP-MOD02-30): only
  // `is_app_locale`, through the languages catalogue's approval.
  'PATCH /admin/v1/config/markets/languages/{code}': gated(
    'language.app_locale.update',
    "MOD-02's gate",
    'MOD-02',
  ),
  'PATCH /admin/v1/config/vendors/{vendor}': gated(
    'config.vendor.update',
    "MOD-02's gate",
    'MOD-02',
  ),
  'POST /admin/v1/config/vendors/{vendor}/rotate-secret': gated(
    'config.vendor.rotate',
    "MOD-02's gate",
    'MOD-02',
  ),
  'POST /admin/v1/jobs/{name}/run': mod02(['job.run']),
  'POST /admin/v1/jobs/runs/{id}/retry': mod02(['job.retry']),

  // MOD-02 translations (MOD-02-API-08, TRX-129): one row each; `i18n.import` is the CLI's only.
  'PUT /admin/v1/i18n/{key}/{locale}': mod02(['i18n.update']),
  'POST /admin/v1/i18n/{key}/{locale}/review': mod02(['i18n.review']),
  'POST /admin/v1/i18n/publish': mod02(['i18n.publish']),

  // MOD-04 A13 (MOD-04-API-05, TRX-206): each write one audit action; a bulk decision one row for
  // the request (each item has its `moderation_actions` row instead).
  // MOD-13 A15 (MOD-13-API-09, P-0587, P-0588, TRX-026): each desk write one audit action; a reveal
  // one row for its kind, naming the field, never its value (rule 24).
  'POST /admin/v1/escalations/{id}/acknowledge': mod13(
    'rule 23: acknowledge: sets acknowledged_at, appends acknowledged and writes escalation.acknowledge',
    ['escalation.acknowledge'],
  ),
  'PATCH /admin/v1/escalations/{id}': mod13(
    'rule 23: a timeline step: a note writes escalation.note.add; a status step escalation.status.update',
    ['escalation.note.add'],
    ['escalation.status.update'],
  ),
  // MOD-18 A35 research (MOD-18-API-06, P-0954).
  'POST /admin/v1/research/studies': mod18a35(
    'studies: added (a code used twice is 409), read, listed and edited, audited; a reader reads but cannot write',
    ['research.study.create'],
  ),
  'PATCH /admin/v1/research/studies/{id}': mod18a35(
    'studies: added (a code used twice is 409), read, listed and edited, audited; a reader reads but cannot write',
    ['research.study.update'],
  ),
  'POST /admin/v1/research/studies/{id}/tasks': mod18a35(
    'tasks: added in order (a task number used twice is 409), listed and edited, audited on the study',
    ['research.study.update'],
  ),
  'PATCH /admin/v1/research/studies/{id}/tasks/{taskId}': mod18a35(
    'tasks: added in order (a task number used twice is 409), listed and edited, audited on the study',
    ['research.study.update'],
  ),
  'POST /admin/v1/research/participants': mod18a35(
    'participants: pseudonyms only (rule 27), one per study, edited and audited',
    ['research.participant.create'],
  ),
  'PATCH /admin/v1/research/participants/{id}': mod18a35(
    'participants: pseudonyms only (rule 27), one per study, edited and audited',
    ['research.participant.update'],
  ),
  'POST /admin/v1/research/sessions': mod18a35(
    'sessions: one per participant per study (rule 28); ten SUS answers 1–5 or none (rule 21); completion needs every task (rule 22) and is final',
    ['research.session.create'],
  ),
  'PATCH /admin/v1/research/sessions/{id}': mod18a35(
    'sessions: one per participant per study (rule 28); ten SUS answers 1–5 or none (rule 21); completion needs every task (rule 22) and is final',
    ['research.session.update'],
    ['research.session.complete'],
  ),
  'PUT /admin/v1/research/sessions/{id}/task-results': mod18a35(
    'task results: the full set replaces what was saved; a task of another study, or one task twice, is refused',
    ['research.session.update'],
  ),
  'POST /admin/v1/research/findings': mod18a35(
    'findings: added and edited; risk accepted only on a wont_fix finding (rule 26), cleared when it leaves wont_fix; audited',
    ['research.finding.create'],
  ),
  'POST /admin/v1/research/studies/{id}/export': mod18a35(
    'export: queued as the A35 research CSV for the study, audited research.export; an unknown study 404, another format 422',
    ['research.export'],
  ),
  'PATCH /admin/v1/research/findings/{id}': mod18a35(
    'findings: added and edited; risk accepted only on a wont_fix finding (rule 26), cleared when it leaves wont_fix; audited',
    ['research.finding.update'],
  ),
  // MOD-18 A34 saved reports and schedules (MOD-18-API-05, P-0955).
  'POST /admin/v1/analytics/reports': mod18a34(
    'reports: the tab’s filters only (rule 11: a member id or another field refused); shared with a role; a duplicate name 409; owner-only edits; an open sets last_opened_at; audited',
    ['analytics.report.create'],
  ),
  'PATCH /admin/v1/analytics/reports/{id}': mod18a34(
    'reports: the tab’s filters only (rule 11: a member id or another field refused); shared with a role; a duplicate name 409; owner-only edits; an open sets last_opened_at; audited',
    ['analytics.report.update'],
  ),
  'DELETE /admin/v1/analytics/reports/{id}': mod18a34(
    'deleting a report deletes its schedules and audits each with it (rule 20)',
    ['analytics.report.delete'],
    ['analytics.report.delete', 'analytics.schedule.delete'],
  ),
  'POST /admin/v1/analytics/exports': mod18a34(
    'export: a tab and its filters queued as the A34 CSV with the admin’s analytics.export scopes (rule 13); a member id refused (rule 11); XLSX 422; audited analytics.export.request',
    ['analytics.export.request'],
  ),
  'POST /admin/v1/analytics/installs/import': mod18a34(
    'all rows or none: inserted, then replaced and unchanged on a second file; audited with counts; analytics.schedules.manage is required',
    ['analytics.installs.import'],
  ),
  'POST /admin/v1/analytics/schedules': mod18a34(
    'schedules: active admin recipients only (rule 18); weekly needs a weekday and monthly a day (rule 19); next_run_at in the schedule’s time zone; edited, paused and deleted, audited',
    ['analytics.schedule.create'],
  ),
  'PATCH /admin/v1/analytics/schedules/{id}': mod18a34(
    'schedules: active admin recipients only (rule 18); weekly needs a weekday and monthly a day (rule 19); next_run_at in the schedule’s time zone; edited, paused and deleted, audited',
    ['analytics.schedule.update'],
  ),
  'DELETE /admin/v1/analytics/schedules/{id}': mod18a34(
    'schedules: active admin recipients only (rule 18); weekly needs a weekday and monthly a day (rule 19); next_run_at in the schedule’s time zone; edited, paused and deleted, audited',
    ['analytics.schedule.delete'],
  ),
  // MOD-13 A18 (MOD-13-API-10a, P-0849): an event cancel, a venue add, edit or deactivation.
  'POST /admin/v1/events/{id}/cancel': mod13a18(
    'rule 26: an admin cancel stores the admin, the reason code and the note, winds the event down (a pending proposal declined, a live share revoked, a scheduled check-in cancelled) and is audited with the members going; outside the scopes 404, once cancelled 409',
    ['event.cancel'],
  ),
  'POST /admin/v1/venues': mod13a18(
    'venues: list and read within the admin’s scopes; add, edit and deactivate audited; a city outside the scopes is refused',
    ['venue.create'],
  ),
  'PATCH /admin/v1/venues/{id}': mod13a18(
    'venues: list and read within the admin’s scopes; add, edit and deactivate audited; a city outside the scopes is refused',
    ['venue.update'],
    ['venue.deactivate'],
  ),
  'POST /admin/v1/escalations/{id}/reveal': mod13(
    'reveal (rule 24): the member’s number, a contact’s number or the coarse area, one audit row per kind naming the field, never its value',
    ['escalation.contact.reveal'],
    ['escalation.location.reveal'],
    ['escalation.member_phone.reveal'],
  ),
  'POST /admin/v1/escalations/{id}/assign': mod13(
    'assign: writes escalation.assign; only an active holder of safety.escalations whose scope covers the escalation',
    ['escalation.assign'],
  ),
  'POST /admin/v1/media/{id}/claim': mod04(['media.claim']),
  'POST /admin/v1/media/{id}/release': mod04(['media.release']),
  'POST /admin/v1/media/{id}/decide': mod04(
    ['media.approve'],
    ['media.escalate'],
    ['media.hide'],
    ['media.reject'],
  ),
  'POST /admin/v1/media/bulk-decide': mod04(['media.bulk_decide']),
  'POST /admin/v1/groups/{id}/approve': mod12(['group.approve']),
  'POST /admin/v1/groups/{id}/pause': mod12(['group.pause']),
  'POST /admin/v1/groups/{id}/resume': mod12(['group.resume']),
  'POST /admin/v1/groups/{id}/remove': mod12(['group.remove']),
  'POST /admin/v1/groups/{id}/dismiss-reports': mod12(['group.reports.dismiss']),
  'POST /admin/v1/groups/{id}/transfer': mod12(['group.transfer']),
  'POST /admin/v1/groups/{id}/request-rename': mod12(['group.reject_name']),
  'POST /admin/v1/groups/{id}/members/{userId}/remove': mod12(['group.member_remove']),

  // MOD-06 A12 (MOD-06-API-07, TRX-222): each write one audit action. "Also ban" (rule 16) asks
  // A11's approval after the decision commits, in its own transaction: `member.ban.request` with
  // the approval's id, written only for a decider who holds `users.ban` and once the `member.ban`
  // executor is registered (MOD-05-API-06, GAP-MOD06-13).
  'POST /admin/v1/badges/{id}/claim': mod06(
    ['claim: in review and audited badge.claim; another reviewer gets 409 naming the holder'],
    ['badge.claim'],
  ),
  'POST /admin/v1/badges/claim-next': mod06(
    ['claim next takes the oldest unclaimed application in scope'],
    ['badge.claim'],
  ),
  'POST /admin/v1/badges/{id}/release': mod06(
    ['release: back to the queue and audited badge.release; only the holder releases'],
    ['badge.release'],
  ),
  'POST /admin/v1/badges/{id}/decide': mod06(
    [
      'approve: approved, verified, ACTIVE, badge grant, case decided, ledger, N12, audited',
      'needs fix: one step to redo, no charge, N13, audited badge.needs_fix; bad input refused',
      'not approved: BASIC, N29, case decided, audited badge.not_approve; refund_id left null',
      'also ban with users.ban: the member.ban approval is asked, or unavailable while no executor is registered',
    ],
    ['badge.approve'],
    ['badge.needs_fix'],
    ['badge.not_approve'],
    ['badge.ban.link', 'badge.not_approve', 'member.ban.request'],
  ),
  'POST /admin/v1/badges/qa/{case_id}/verdict': mod06(
    ['QA list and verdict: sampled auto-decisions; disagree needs a reason; audited badge.qa.*'],
    ['badge.qa.agree'],
    ['badge.qa.disagree'],
  ),
  'POST /admin/v1/prompts/{id}/decide': mod04(['prompt.approve'], ['prompt.remove']),

  // MOD-09 A14 cases (MOD-09-API-06, TRX-279): each write one audit action; a decision also writes
  // `moderation_actions` (dismiss, escalate) or runs MOD-05's command, which audits itself.
  'POST /admin/v1/cases/claim-next': mod09(['case.claim']),
  'POST /admin/v1/cases/{id}/claim': mod09(['case.claim']),
  'POST /admin/v1/cases/{id}/release': mod09(['case.release']),
  'POST /admin/v1/cases/{id}/assign': mod09(['case.assign']),
  'POST /admin/v1/cases/{id}/decide': mod09(['case.decide']),

  // MOD-09 A17 rules (MOD-09-API-09, TRX-287): every change is an approval request (rule 28); the
  // test panel's run is one audit row of counts (rule 31).
  'POST /admin/v1/abuse-rules': {
    module: 'MOD-09',
    writes: [['abuse_rule.create.request']],
    executes: 'abuse_rule.create',
    proof: "MOD-09's own tests (safety-rules/safety-rules.integration.test.ts)",
  },
  'PATCH /admin/v1/abuse-rules/{id}': mod09(
    ['abuse_rule.disable.request'],
    ['abuse_rule.update.request'],
  ),
  'POST /admin/v1/abuse-rules/{id}/test': mod09(['abuse_rule.test']),
  'POST /admin/v1/abuse-rules/test': mod09(['abuse_rule.test']),
  // MOD-09 A17 reason codes (MOD-09-API-09c, TRX-290): every change is an approval request
  // (GAP-MOD09-72); A14 safety macros are audited edits.
  'POST /admin/v1/sanctions/reasons': {
    module: 'MOD-09',
    writes: [['sanction_reason.create.request']],
    executes: 'sanction_reason.create',
    proof: "MOD-09's own tests (safety-catalogue/safety-catalogue.integration.test.ts)",
  },
  'PATCH /admin/v1/sanctions/reasons/{code}': {
    module: 'MOD-09',
    writes: [['sanction_reason.update.request']],
    executes: 'sanction_reason.update',
    proof: "MOD-09's own tests (safety-catalogue/safety-catalogue.integration.test.ts)",
  },
  'POST /admin/v1/macros': mod09(['macro.create']),
  'PATCH /admin/v1/macros/{id}': mod09(['macro.update']),
  'DELETE /admin/v1/macros/{id}': mod09(['macro.delete']),
  // MOD-09-API-06b (P-0490, TRX-282): each write one audit action (MOD-01 rule 37, watching too).
  // A failed check's ban runs MOD-05's command, which audits itself.
  'PUT /admin/v1/cases/{id}/watch': { ...mod09(['case.watch']), proof: P0490_PROOF },
  'DELETE /admin/v1/cases/{id}/watch': { ...mod09(['case.unwatch']), proof: P0490_PROOF },
  'POST /admin/v1/cases/{id}/qa': { ...mod09(['case.qa']), proof: P0490_PROOF },
  'POST /admin/v1/cases/{id}/age-check': { ...mod09(['case.decide']), proof: P0490_PROOF },
  'POST /admin/v1/age-checks/{id}/decide': { ...mod09(['age_check.decide']), proof: P0490_PROOF },
  // An ID open writes one evidence-view row, the field names only.
  'POST /admin/v1/age-checks/{id}/document': {
    ...mod09(['age_check.document.view']),
    proof: P0490_PROOF,
  },
  // MOD-09-API-09b (P-0499, TRX-289): the related-account review, and device ban and unban, each
  // an approval request under users.ban (GAP-MOD09-06); MOD-09's own tests drive them.
  'PATCH /admin/v1/risk/identity-links/{id}': {
    module: 'MOD-09',
    writes: [['risk.identity_link.review']],
    proof: "MOD-09's own tests (safety-risk/safety-risk.integration.test.ts)",
  },
  'POST /admin/v1/risk/devices/{hash}/ban': gated(
    'risk.device.ban',
    "MOD-09's own tests (safety-risk/safety-risk.integration.test.ts)",
    'MOD-09',
  ),
  'POST /admin/v1/risk/devices/{hash}/unban': gated(
    'risk.device.unban',
    "MOD-09's own tests (safety-risk/safety-risk.integration.test.ts)",
    'MOD-09',
  ),
  // MOD-09 A16 (MOD-09-API-08, TRX-284): the ladder changes only by approval; an appeal decision
  // is one action, and an overturn that credits paid days also writes `member.credit.create`.
  'PUT /admin/v1/sanctions/ladder': {
    module: 'MOD-09',
    writes: [['sanctions.ladder.update.request']],
    executes: 'sanctions.ladder.update',
    proof: "MOD-09's own tests (safety-ladder/safety-ladder.integration.test.ts)",
  },
  'POST /admin/v1/appeals/{id}/claim': mod09(['appeal.claim']),
  'POST /admin/v1/appeals/{id}/decide': mod09(
    ['appeal.overturn'],
    ['appeal.overturn', 'member.credit.create'],
    ['appeal.uphold'],
  ),
  'POST /admin/v1/appeals/{id}/evidence': mod09(['appeal.evidence.view']),
  // MOD-09 A14 reports (MOD-09-API-07, P-0491, TRX-283): each write one audit action; each evidence
  // open one `report.evidence.view` row with its reason (rule 16); a refusal writes none.
  // MOD-17 security incidents register (MOD-17-API-05, P-0656, TRX-437): one action per write; a
  // refused write (step-up, If-Match, a step back) writes none.
  // MOD-17-API-04 (P-0773, TRX-548): IP rules under `security.ip_lists` (four eyes); a PATCH asks
  // for an update or a removal.
  'POST /admin/v1/network/ip-rules': gated(
    'security.ip_rule.create',
    '../network-rules/network-rules.integration.test.ts',
    'MOD-17',
  ),
  'PATCH /admin/v1/network/ip-rules/{id}': {
    module: 'MOD-17',
    writes: [['security.ip_rule.update.request'], ['security.ip_rule.remove.request']],
    executes: 'security.ip_rule.update',
    proof: '../network-rules/network-rules.integration.test.ts',
  },
  // MOD-17-API-04 (P-0781, TRX-556): a proposal files its response's request and links the
  // detection; a dismissal is one row (GAP-MOD17-06).
  'POST /admin/v1/network/detections/{id}/propose': {
    module: 'MOD-17',
    writes: [
      ['network.response.propose', 'security.ip_rule.create.request'],
      ['network.response.propose', 'security.rate_limit.update.request'],
    ],
    proof: '../network-rules/network-detections.integration.test.ts',
  },
  'POST /admin/v1/network/detections/{id}/dismiss': {
    module: 'MOD-17',
    writes: [['security.detection.dismiss'], []],
    proof: '../network-rules/network-detections.integration.test.ts',
  },
  'POST /admin/v1/network/incidents': {
    module: 'MOD-17',
    writes: [['security.incident.create'], []],
    proof: `../network-incidents/network-incidents.integration.test.ts › create: 201 with an SI-nnnn ref, open, an ETag and one audited row with its reason`,
  },
  'PATCH /admin/v1/network/incidents/{id}': {
    module: 'MOD-17',
    writes: [['security.incident.update'], []],
    proof: `../network-incidents/network-incidents.integration.test.ts › rule 13: forward only; a jump stamps contained_at and resolved_at; back is 409`,
  },
  'PATCH /admin/v1/reports/{id}': {
    module: 'MOD-09',
    writes: [['report.triage'], []],
    proof: `../safety-reports/safety-reports.integration.test.ts › triage: If-Match is the report’s updated_at; a stale tag is 412, none is 428; the case priority moves`,
  },
  'POST /admin/v1/reports/{id}/resolve': {
    module: 'MOD-09',
    writes: [['report.resolve'], []],
    proof: `../safety-reports/safety-reports.integration.test.ts › resolve dismissed: the case closes, no N22; a second resolve is 409`,
  },
  'POST /admin/v1/reports/{id}/duplicate': {
    module: 'MOD-09',
    writes: [['report.duplicate'], []],
    proof: `../safety-reports/safety-reports.integration.test.ts › duplicate: links to an open primary; resolving the primary closes it and N22 reaches its reporter`,
  },
  'POST /admin/v1/reports/{id}/evidence': {
    module: 'MOD-09',
    writes: [['report.evidence.view'], []],
    proof: `../safety-reports/safety-reports.integration.test.ts › rules 16–17: frozen evidence only, roles not names, signed media, no-store, one audit row per open with its reason`,
  },

  // MOD-16 legal documents (MOD-16-API-01, P-0575, TRX-360): a draft create and edit, and the
  // publish request under `legal.publish` (four eyes, step-up).
  'POST /admin/v1/legal': {
    module: 'MOD-16',
    writes: [['legal.version.create']],
    proof: LEGAL_PROOF,
  },
  'PATCH /admin/v1/legal/{id}': {
    module: 'MOD-16',
    writes: [['legal.version.update']],
    proof: LEGAL_PROOF,
  },
  'POST /admin/v1/legal/{id}/publish': gated('legal.publish', LEGAL_PROOF, 'MOD-16'),
  // MOD-16-API-04 (P-0624, TRX-407): "Erase now" under `users.erase` (four eyes, step-up).
  'POST /admin/v1/privacy/deletions/{user_id}/erase-now': gated(
    'privacy.erase_now',
    ERASE_NOW_PROOF,
    'MOD-16',
  ),
  // MOD-16-API-05a (P-0702, TRX-480): legal holds under `privacy.legal_holds` (four eyes).
  'POST /admin/v1/privacy/legal-holds': gated(
    'privacy.legal_hold.place',
    LEGAL_HOLDS_PROOF,
    'MOD-16',
  ),
  'PATCH /admin/v1/privacy/legal-holds/{id}': gated(
    'privacy.legal_hold.release',
    LEGAL_HOLDS_PROOF,
    'MOD-16',
  ),
  // P-1322 (GAP-MOD16-52): a live hold's review date, through the placing approval path.
  'POST /admin/v1/privacy/legal-holds/{id}/review-date': gated(
    'privacy.legal_hold.review_update',
    "MOD-16's own tests (privacy/privacy-legal-holds.integration.test.ts › P-1322 (GAP-MOD16-52): a live hold’s review date changes through approval, only to a future date; the placing approval stays; audited)",
    'MOD-16',
  ),
  // MOD-15 A28 pages, sections and blocks (MOD-15-API-02, P-0571, TRX-356).
  ...cmsResource('/cms/pages', 'page'),
  'PUT /admin/v1/cms/pages/{id}/sections': mod15('cms.page.update'),
  ...cmsResource('/cms/blocks', 'block'),
  'DELETE /admin/v1/cms/blocks/{id}': mod15('cms.block.delete'),
  // MOD-15-API-06a (P-0854, TRX-628): the A29 collections. FAQs, press items and journal articles
  // take the content workflow (a press item has no locale, so no native review); a link check,
  // a category edit and an author's create or edit are one audited transaction each.
  ...cmsResource('/cms/faqs', 'faq', { proof: A29_COLLECTIONS }),
  ...cmsResource('/cms/press', 'press', { localised: false, proof: A29_COLLECTIONS }),
  'POST /admin/v1/cms/press/{id}/link-check': mod15('cms.press.link_check', A29_COLLECTIONS),
  ...cmsResource('/cms/journal/articles', 'article', { proof: A29_COLLECTIONS }),
  'PATCH /admin/v1/cms/journal/categories/{id}': mod15('cms.category.update', A29_COLLECTIONS),
  'POST /admin/v1/cms/authors': mod15('cms.author.create', A29_COLLECTIONS),
  'PATCH /admin/v1/cms/authors/{id}': mod15('cms.author.update', A29_COLLECTIONS),
  // MOD-15-API-09 part a (P-0859, TRX-633): an application's status and notes, and its CV opened
  // after a reason (a reveal).
  'PATCH /admin/v1/cms/applications/{id}': mod15(
    'cms.application.update',
    'careers/careers.integration.test.ts',
  ),
  'POST /admin/v1/cms/applications/{id}/cv': mod15(
    'cms.application.cv_open',
    'careers/careers.integration.test.ts',
  ),
  // MOD-15-API-06 grants (P-0871, TRX-646): an investor document grant and its revocation.
  'POST /admin/v1/cms/investors/{id}/grants': mod15(
    'cms.investor_document.grant',
    'investor-grants/investor-grants.integration.test.ts',
  ),
  'POST /admin/v1/cms/investors/{id}/grants/{grantId}/revoke': mod15(
    'cms.investor_document.grant_revoke',
    'investor-grants/investor-grants.integration.test.ts',
  ),
  // MOD-15-API-06b (P-0855, TRX-629): stories, careers and investors take the content workflow (a
  // job and an investor document have no locale, so no native review); a story's withdrawal and an
  // investor document's finance sign-off are one audited transaction each.
  ...cmsResource('/cms/stories', 'story', { proof: A29_STORIES }),
  'POST /admin/v1/cms/stories/{id}/withdraw': mod15('cms.story.withdraw', A29_STORIES),
  // P-1187 (TRX-961): a share's photos promoted into its story (one row; a repeat that changes
  // nothing writes none), and one removed before the story is published.
  'POST /admin/v1/cms/stories/{id}/photos': mod15(
    'cms.story.photos_promote',
    'cms/story-photos.integration.test.ts',
  ),
  'DELETE /admin/v1/cms/stories/{id}/photos/{mediaId}': mod15(
    'cms.story.photos_unpromote',
    'cms/story-photos.integration.test.ts',
  ),
  ...cmsResource('/cms/careers', 'job', { localised: false, proof: A29_STORIES }),
  ...cmsResource('/cms/investors', 'investor_document', { localised: false, proof: A29_STORIES }),
  'POST /admin/v1/cms/investors/{id}/finance-signoff': mod15(
    'cms.investor_document.finance_signoff',
    A29_STORIES,
  ),
  // MOD-15-API-07 (P-0856, TRX-630): a signed preview link; nothing is stored but the audit row.
  'POST /admin/v1/cms/preview-links': mod15(
    'cms.preview_link.create',
    'cms/publishing.integration.test.ts',
  ),
  // MOD-15 A28 site settings and redirects (MOD-15-API-04, P-0579, TRX-364): a settings change is
  // direct, or for maintenance and emergency_numbers a request the engine executes.
  'PUT /admin/v1/cms/settings/{key}': {
    module: 'MOD-15',
    writes: [['cms.settings.update'], ['cms.settings.update.request'], []],
    executes: 'cms.settings.update',
    proof: "MOD-15's own tests (cms/cms-settings.integration.test.ts)",
  },
  'POST /admin/v1/cms/redirects': mod15('cms.redirect.create'),
  'PATCH /admin/v1/cms/redirects/{id}': mod15('cms.redirect.update'),
  'DELETE /admin/v1/cms/redirects/{id}': mod15('cms.redirect.delete'),
  // MOD-15-API-05 (P-0769, TRX-544): the media library. An upload and an edit are one audited
  // transaction; complete writes its outcome once (ready, or rejected on a mismatch), and a
  // repeat, or an upload not yet arrived, writes none.
  'POST /admin/v1/cms/media/upload-url': {
    module: 'MOD-15',
    writes: [['cms.media.upload'], []],
    proof: "MOD-15's own tests (cms/media.integration.test.ts)",
  },
  'POST /admin/v1/cms/media/{id}/complete': {
    module: 'MOD-15',
    writes: [['cms.media.complete'], []],
    proof: "MOD-15's own tests (cms/media.integration.test.ts)",
  },
  // MOD-15-WRK-01b (P-0857, TRX-631): an item cms.media.process gave up on, queued again.
  'POST /admin/v1/cms/media/{id}/reprocess': mod15(
    'cms.media.reprocess',
    'cms/media.integration.test.ts',
  ),
  'PATCH /admin/v1/cms/media/{id}': {
    module: 'MOD-15',
    writes: [['cms.media.update'], []],
    proof: "MOD-15's own tests (cms/media.integration.test.ts)",
  },
  // MOD-16-API-01b (P-0583, TRX-368; GAP-MOD16-18): the native review of a pcm or fr draft.
  'POST /admin/v1/legal/{id}/native-review': {
    module: 'MOD-16',
    writes: [['legal.version.native_review']],
    proof: LEGAL_PROOF,
  },
  // MOD-16-API-03 (P-0627, TRX-411): A36 Exports, the export of a privacy request (a new row or
  // today's row linked, ruling Q4) and the retry of a failed build; refusals write nothing.
  'POST /admin/v1/privacy/requests/{id}/export': {
    module: 'MOD-16',
    writes: [['privacy.export.create']],
    proof: PRIVACY_EXPORTS_PROOF,
  },
  'POST /admin/v1/privacy/exports/{id}/retry': {
    module: 'MOD-16',
    writes: [['privacy.export.retry']],
    proof: PRIVACY_EXPORTS_PROOF,
  },
  // MOD-16-API-05b (P-0703, TRX-481): the A36 privacy request register.
  'POST /admin/v1/privacy/requests': {
    module: 'MOD-16',
    writes: [['privacy.request.create']],
    proof: PRIVACY_REQUESTS_PROOF,
  },
  'PATCH /admin/v1/privacy/requests/{id}': {
    module: 'MOD-16',
    writes: [['privacy.request.update']],
    proof: PRIVACY_REQUESTS_PROOF,
  },
  'POST /admin/v1/privacy/requests/{id}/complete': {
    module: 'MOD-16',
    writes: [['privacy.request.complete']],
    proof: PRIVACY_REQUESTS_PROOF,
  },
  'POST /admin/v1/privacy/requests/{id}/reject': {
    module: 'MOD-16',
    writes: [['privacy.request.reject']],
    proof: PRIVACY_REQUESTS_PROOF,
  },
  // P-0758 (GAP-MOD16-45): the requester's withdrawal, recorded by the DPO.
  'POST /admin/v1/privacy/requests/{id}/withdraw': {
    module: 'MOD-16',
    writes: [['privacy.request.withdraw']],
    proof: PRIVACY_REQUESTS_PROOF,
  },
  // P-0757 (MOD-16 rule 28): birth-date rectification under `privacy.rectify` (four eyes).
  'POST /admin/v1/privacy/requests/{id}/rectify-birth-date': gated(
    'privacy.request.birth_date_rectify',
    "MOD-16's own tests (privacy/privacy-rectify.integration.test.ts)",
    'MOD-16',
  ),
  // P-0713 (GAP-MOD16-55): the audited reveal of a requester's address, as MOD-05's.
  'POST /admin/v1/privacy/requests/{id}/reveal': {
    module: 'MOD-16',
    writes: [[], ['privacy.request.reveal'], ['privacy.request.reveal.denied']],
    proof: PRIVACY_REQUESTS_PROOF,
  },

  // P-0759 (TRX-536): privacy request evidence. The upload is audited; the complete only checks
  // the upload (nothing to audit); the view is audited every time with its reason.
  'POST /admin/v1/privacy/requests/{id}/evidence/upload-url': {
    module: 'MOD-16',
    writes: [['privacy.evidence.upload']],
    proof: PRIVACY_EVIDENCE_PROOF,
  },
  'POST /admin/v1/privacy/requests/{id}/evidence/{evidenceId}/complete': {
    module: 'MOD-16',
    writes: [[]],
    proof: PRIVACY_EVIDENCE_PROOF,
  },
  'POST /admin/v1/privacy/requests/{id}/evidence/{evidenceId}/view': {
    module: 'MOD-16',
    writes: [['privacy.evidence.view']],
    proof: PRIVACY_EVIDENCE_PROOF,
  },

  // MOD-11 templates (MOD-11-API-04a, TRX-152): a create, and a PATCH that is either a direct
  // edit or, for `required_channels` alone, an approval request (GAP-MOD11-17).
  'POST /admin/v1/templates': {
    module: 'MOD-11',
    writes: [['template.create']],
    proof: "MOD-11's gate",
  },
  'PATCH /admin/v1/templates/{code}': {
    module: 'MOD-11',
    writes: [['template.required_channels.update.request'], ['template.update']],
    executes: 'template.required_channels.update',
    proof: "MOD-11's gate",
  },
  // MOD-11-API-04b (TRX-164): a preview writes nothing (plan §4); a test send writes one row, and
  // P-1394 (TRX-1169): a send the vendor refuses after it adds `template.test_send_failed`.
  'POST /admin/v1/templates/{code}/preview': {
    module: 'MOD-11',
    writes: [[]],
    proof: "MOD-11's gate",
  },
  'POST /admin/v1/templates/{code}/test-send': {
    module: 'MOD-11',
    writes: [['template.test_send'], ['template.test_send', 'template.test_send_failed']],
    proof: "MOD-11's gate",
  },
  // P-1423 (TRX-1198; GAP-MOD11-02): the admin's own test destinations. A set or a remove writes
  // one row; nothing to remove writes none; the SMS code's send writes one (and a second when the
  // vendor refuses it); a wrong or ended code writes none.
  'PUT /admin/v1/me/test-destinations/push': {
    module: 'MOD-11',
    writes: [['admin.test_destination.set']],
    proof: "MOD-11's gate",
  },
  'PUT /admin/v1/me/test-destinations/sms': {
    module: 'MOD-11',
    writes: [
      ['admin.test_destination.code_sent'],
      ['admin.test_destination.code_send_failed', 'admin.test_destination.code_sent'],
    ],
    proof: "MOD-11's gate",
  },
  'POST /admin/v1/me/test-destinations/sms/verify': {
    module: 'MOD-11',
    writes: [['admin.test_destination.set'], []],
    proof: "MOD-11's gate",
  },
  'DELETE /admin/v1/me/test-destinations/{channel}': {
    module: 'MOD-11',
    writes: [['admin.test_destination.remove'], []],
    proof: "MOD-11's gate",
  },
  // MOD-00 console (MOD-00-API-followup-notifications-saved-views, GAP-MOD00-07): the admin's own
  // notices and saved views. Each write that changes a row is audited; a
  // repeat mark changes nothing and writes none. Read-all writes one row with the count.
  'POST /admin/v1/notifications/{notification_id}/read': {
    module: 'MOD-00',
    writes: [['admin.notification.read'], []],
    proof: CONSOLE_READ,
  },
  'POST /admin/v1/notifications/read-all': {
    module: 'MOD-00',
    writes: [['admin.notification.read_all'], []],
    proof: CONSOLE_READ,
  },
  'POST /admin/v1/saved-views': {
    module: 'MOD-00',
    writes: [['admin.saved_view.create']],
    proof: CONSOLE_VIEWS,
  },
  'PATCH /admin/v1/saved-views/{view_id}': {
    module: 'MOD-00',
    writes: [['admin.saved_view.update']],
    proof: CONSOLE_VIEWS,
  },
  'DELETE /admin/v1/saved-views/{view_id}': {
    module: 'MOD-00',
    writes: [['admin.saved_view.delete']],
    proof: CONSOLE_VIEWS,
  },
  // MOD-11 A26 suppressions (MOD-11-API-06, TRX-165): the exact search reads only and writes no
  // audit row; a removal writes one (GAP-MOD11-23, GAP-MOD11-24).
  // P-1282 (TRX-1056, GAP-MOD05-20): global search with its term in the body; a read, no row.
  'POST /admin/v1/search': {
    module: 'MOD-00',
    writes: [[]],
    proof:
      '../../platform/search/routes.test.ts › answers as the GET did, from the body, never cached',
  },
  'POST /admin/v1/email-suppressions/search': {
    module: 'MOD-11',
    writes: [[]],
    proof: 'logs-admin.integration.test.ts › search is exact, in the body, case-insensitive',
  },
  'POST /admin/v1/email-suppressions/remove': {
    module: 'MOD-11',
    writes: [['email_suppression.remove']],
    proof:
      'logs-admin.integration.test.ts › a removal deletes the row and is audited with only the masked address',
  },

  // MOD-05 member administration (MOD-05-API-01): a reveal writes one row naming the fields. A
  // refusal for scope, an unknown or erased member, or another member's row writes one
  // `member.pii.reveal.denied` in its own transaction (MOD-05-API-03b, TRX-218); a refusal
  // before the store (permission, step-up, validation) writes none.
  'POST /admin/v1/members/{id}/pii/reveal': {
    module: 'MOD-05',
    writes: [[], ['member.pii.reveal'], ['member.pii.reveal.denied']],
    proof: [
      MEMBER_REVEAL,
      '../member-administration/member-admin.integration.test.ts › 404 out of scope (country and city grants), unknown or erased; no reveal row',
      `${M360B} › a denied reveal writes one member.pii.reveal.denied row, no reveal row, no value, and the same 404`,
      // MOD-05-API-03a: the row-level reveal writes the same action, naming the row.
      `${M360} › row-level reveal: a device last_ip and a consent ip and user_agent; the audit row holds no value`,
      `${M360} › row-level reveal: another member's row, or a field of the wrong row kind, is refused`,
    ],
  },

  // MOD-05 member directory (P-0694, GAP-MOD05-18): the identifier search, in the body. A full
  // e-mail or phone writes one row with the query masked (rule 4); part of one, or a refusal,
  // writes none.
  'POST /admin/v1/members/search': {
    module: 'MOD-05',
    writes: [[], ['member.search.identifier']],
    proof: [
      '../member-administration/member-directory.integration.test.ts › an e-mail or phone search finds the member and writes member.search.identifier with the query masked; a nickname search writes nothing (rule 4)',
      '../member-administration/member-directory.integration.test.ts › POST search: a nickname or id is 422 without repeating it; part of an address matches no one and is not audited; scope applies (rule 2)',
    ],
  },

  // MOD-05 member directory (MOD-05-API-02): "export selected" is an approval request; a refusal
  // (out of scope, unknown or erased, over the bulk limit) writes nothing.
  'POST /admin/v1/members/exports': {
    module: 'MOD-05',
    writes: [['member.export.request'], []],
    executes: 'member.export',
    proof: [
      MEMBER_EXPORT,
      '../member-administration/member-directory.integration.test.ts › export: a member outside the requester scope, unknown or erased is 404 and nothing is audited',
    ],
  },

  // MOD-11 broadcasts (MOD-11-API-05a): drafts and estimates are direct writes; scheduling is an
  // approval request (rule 15); a cancel also withdraws the requester's own open request.
  'POST /admin/v1/broadcasts': {
    module: 'MOD-11',
    writes: [['broadcast.create']],
    proof: "MOD-11's gate",
  },
  'PATCH /admin/v1/broadcasts/{id}': {
    module: 'MOD-11',
    writes: [['broadcast.update']],
    proof: "MOD-11's gate",
  },
  'POST /admin/v1/broadcasts/{id}/estimate': {
    module: 'MOD-11',
    writes: [['broadcast.update']],
    proof: "MOD-11's gate",
  },
  'POST /admin/v1/broadcasts/{id}/schedule': gated('broadcast.schedule', "MOD-11's gate", 'MOD-11'),
  'POST /admin/v1/broadcasts/{id}/cancel': {
    module: 'MOD-11',
    writes: [['broadcast.cancel'], ['approval.cancel', 'broadcast.cancel']],
    proof: "MOD-11's gate",
  },

  // MOD-11 announcements (MOD-11-API-05c, GAP-MOD11-42): a draft is created; a PATCH changes
  // fields or publishes (`announcement.update`), ends it, or for an all-member audience asks a
  // second admin to publish it (rule 18).
  'POST /admin/v1/announcements': {
    module: 'MOD-11',
    writes: [['announcement.create']],
    proof: "MOD-11's gate",
  },
  'PATCH /admin/v1/announcements/{id}': {
    module: 'MOD-11',
    writes: [['announcement.update'], ['announcement.end'], ['announcement.publish.request']],
    executes: 'announcement.publish',
    proof: "MOD-11's gate",
  },

  // MOD-07 Spotlight (MOD-07-API-08, TRX-244): a scheduled turn skipped or cancelled at once, one
  // audited transaction each.
  'POST /admin/v1/spotlight/{id}/skip': {
    module: 'MOD-07',
    writes: [['spotlight.turn.skip']],
    proof: "MOD-07's gate",
  },
  'POST /admin/v1/spotlight/{id}/cancel': {
    module: 'MOD-07',
    writes: [['spotlight.turn.cancel']],
    proof: "MOD-07's gate",
  },
  // MOD-05 member actions (MOD-05-API-04, P-0399): one row per change, in its transaction (rule 7);
  // the bulk revoke writes one per member it reaches, none when it reaches none.
  'PATCH /admin/v1/members/{id}': mod05(
    `${MEMBER_ACTIONS} › rectify changes only account fields, audited with names masked`,
    ['member.update'],
  ),
  'POST /admin/v1/members/{id}/nickname/reset': mod05(
    `${MEMBER_ACTIONS} › nickname reset: first name as nickname, old one held for nickname.hold_days`,
    ['member.nickname.reset'],
  ),
  'POST /admin/v1/members/{id}/content/clear': mod05(
    `${MEMBER_ACTIONS} › rule 8: content clear only empties fields, with a remove_content action`,
    ['member.content.clear'],
  ),
  'POST /admin/v1/members/{id}/profile/hide': mod05(
    `${MEMBER_ACTIONS} › hide sets restricted once; an already hidden profile keeps its reason`,
    ['member.profile.hide'],
  ),
  // MOD-06 rule 23 (P-0967): A11 "Ask to re-verify" opens the request, its case and the
  // application in one audited transaction.
  'POST /admin/v1/members/{id}/reverification': mod05(
    '../verification/reverification.integration.test.ts › rule 23: a forced re-verification opens a new application at face_check on the original purchase; the member stays verified; after the face check the submit charges nothing; the approval completes the request',
    ['member.reverify.request'],
  ),
  'POST /admin/v1/members/{id}/sessions/revoke': mod05(
    `${MEMBER_ACTIONS} › sessions revoke ends every live session with reason admin and denies them after commit`,
    ['member.sessions.revoke'],
  ),
  'POST /admin/v1/members/sessions/revoke': mod05(
    '../member-administration/member-actions.test.ts › bulk revoke: at most admin.bulk_action_max, duplicates once, out of scope and unknown are not_found',
    [],
    ['member.sessions.revoke'],
  ),
  'POST /admin/v1/members/{id}/grants': mod05(
    `${MEMBER_ACTIONS} › rule 17: a comp grant ends, recomputes the role and leaves no drift`,
    ['member.entitlement.grant'],
  ),
  'POST /admin/v1/members/{id}/credits': mod05(
    `${MEMBER_ACTIONS} › a credit is recorded unapplied`,
    ['member.credit.create'],
  ),
  // MOD-05-API-06: asked here, executed by a second admin's approval (rules 13, 14, 16).
  'POST /admin/v1/members/{id}/bans': gated(
    'member.ban',
    `${BANS} › rule 13: a ban waits for a second admin, then runs the stored change`,
    'MOD-05',
  ),
  'POST /admin/v1/members/{id}/bans/{rid}/lift': gated(
    'member.unban',
    `${BANS} › rule 14: unban lifts the ban and what it set; another ban’s device stays banned`,
    'MOD-05',
  ),
  'POST /admin/v1/members/duplicates/resolve': gated(
    'member.duplicate.resolve',
    `${BANS} › rule 16: a ban-evasion duplicate is banned; an innocent one is scheduled for deletion`,
    'MOD-05',
  ),
  // MOD-05 sanctions (MOD-05-API-05, P-0401, TRX-214): one row per write, in its transaction.
  'POST /admin/v1/members/{id}/restrictions': mod05(
    `${SANCTIONS} › restrict: the row, its ledger action, the status, N21 and one audit row; the guard reads the scope (rule 9)`,
    ['member.restriction.create'],
  ),
  'POST /admin/v1/members/{id}/restrictions/{rid}/lift': mod05(
    `${SANCTIONS} › lift a restriction with credit days: back to active (rule 10)`,
    ['member.restriction.lift'],
  ),
  'POST /admin/v1/members/{id}/suspensions': mod05(
    `${SANCTIONS} › suspend: sessions ended, profile hidden, web billing paused, N36 (rule 11)`,
    ['member.suspension.create'],
  ),
  'POST /admin/v1/members/{id}/suspensions/{rid}/lift': mod05(
    `${SANCTIONS} › lift a suspension: status from what is still live, profile shown, billing resumed, lost days credited, N35 (rule 12)`,
    ['member.suspension.lift'],
  ),

  // MOD-15 A29 waitlist (MOD-15-API-08b, P-0645, TRX-428): the export and the launch message go
  // through a second admin (their approval writes `.request`, the approval the action); an invite
  // and a revoke are one audited transaction each.
  'POST /admin/v1/cms/waitlist/export': gated(
    'waitlist.export',
    "MOD-15's own tests (waitlist/waitlist-admin.integration.test.ts)",
    'MOD-15',
  ),
  'POST /admin/v1/cms/waitlist/notify-launch': gated(
    'waitlist.launch_notify',
    "MOD-15's own tests (waitlist/waitlist-admin.integration.test.ts)",
    'MOD-15',
  ),
  'POST /admin/v1/cms/waitlist/{id}/invite': {
    module: 'MOD-15',
    writes: [['waitlist.invite.send']],
    proof: "MOD-15's own tests (waitlist/waitlist-admin.integration.test.ts)",
  },
  'POST /admin/v1/cms/beta-invites/{id}/revoke': {
    module: 'MOD-15',
    writes: [['waitlist.invite.revoke']],
    proof: "MOD-15's own tests (waitlist/waitlist-admin.integration.test.ts)",
  },
};

/**
 * MOD-05-API-03a: the reads that write an audit row (plan §4.1, rule 7), in the same form. They are
 * not writes, so they are not in `AUDIT_CONTRACT`; every Member 360 read of the document
 * (`GET /admin/v1/members/{id}…`) has a row here, the tabs that audit nothing with `[[]]`. A
 * refusal (out of scope, unknown, erased) writes nothing.
 */
const M360_TAB_PROOF = `${M360} › the devices tab writes exactly one member.tab.view; the other tabs write none`;
const quietTab: Row = { module: 'MOD-05', writes: [[]], proof: M360_TAB_PROOF };
const M360B_TAB_PROOF = `${M360B} › billing and safety each write exactly one member.tab.view; the other 03b tabs write none`;
const quietTabB: Row = { module: 'MOD-05', writes: [[]], proof: M360B_TAB_PROOF };
const READ_AUDITS: Record<string, Row> = {
  'GET /admin/v1/members/{id}': {
    module: 'MOD-05',
    writes: [[], ['member.view']],
    proof: [
      `${M360} › GET /members/{id}: the header and overview, masked, and exactly one member.view`,
      `${M360} › GET /members/{id}: out of scope, unknown or erased is 404, and nothing is audited`,
    ],
  },
  'GET /admin/v1/members/{id}/devices': {
    module: 'MOD-05',
    writes: [[], ['member.tab.view']],
    proof: M360_TAB_PROOF,
  },
  'GET /admin/v1/members/{id}/profile': quietTab,
  // P-0695 (GAP-MOD05-19): the A11 dialogs' options, a read with no audit row.
  'GET /admin/v1/members/{id}/sanction-options': {
    module: 'MOD-05',
    writes: [[]],
    proof: `${SANCTIONS} › sanction options (P-0695): the reasons with their allowed actions, the durations and the ladder suggestion; not audited`,
  },
  // P-1042 (TRX-818): the media and data-requests tabs write member.tab.view too.
  'GET /admin/v1/members/{id}/media': {
    module: 'MOD-05',
    writes: [[], ['member.tab.view']],
    proof: `${M360} › P-1042: the media tab writes exactly one member.tab.view (STD-11 THR-55); out of scope none`,
  },
  'GET /admin/v1/members/{id}/prompts': quietTab,
  'GET /admin/v1/members/{id}/verification': quietTab,
  'GET /admin/v1/members/{id}/consents': quietTab,
  'GET /admin/v1/members/{id}/audit': quietTab,
  // MOD-05-API-03b (TRX-218): billing and safety write `member.tab.view` (§4.1); the others none.
  'GET /admin/v1/members/{id}/billing': {
    module: 'MOD-05',
    writes: [[], ['member.tab.view']],
    proof: M360B_TAB_PROOF,
  },
  'GET /admin/v1/members/{id}/safety': {
    module: 'MOD-05',
    writes: [[], ['member.tab.view']],
    proof: M360B_TAB_PROOF,
  },
  'GET /admin/v1/members/{id}/connections': quietTabB,
  'GET /admin/v1/members/{id}/notifications': quietTabB,
  'GET /admin/v1/members/{id}/support': quietTabB,
  'GET /admin/v1/members/{id}/data-requests': {
    module: 'MOD-05',
    writes: [[], ['member.tab.view']],
    proof: `${M360B} › P-1042: data requests write exactly one member.tab.view; the privacy.requests detail needs a fresh step-up`,
  },
  'GET /admin/v1/members/{id}/timeline': quietTabB,
};

/**
 * MOD-10 A19 (MOD-10-API-10a, TRX-311): the detail reads of a member's billing write one audit row;
 * an unknown id writes none.
 */
const BILLING_DETAIL_PROOF = `${BILLING}A19 detail reads: each writes exactly one view row; an unknown id is 404 and writes none`;
const BILLING_READ_AUDITS: Record<string, Row> = {
  'GET /admin/v1/billing/subscriptions/{id}': {
    module: 'MOD-10',
    writes: [[], ['billing.subscription.view']],
    proof: BILLING_DETAIL_PROOF,
  },
  'GET /admin/v1/billing/transactions/{id}': {
    module: 'MOD-10',
    writes: [[], ['billing.transaction.view']],
    proof: BILLING_DETAIL_PROOF,
  },
  'GET /admin/v1/billing/webhooks/{id}': {
    module: 'MOD-10',
    writes: [[], ['billing.webhook.view']],
    proof: BILLING_DETAIL_PROOF,
  },
  // P-1043 (TRX-819): the receipt-PDF link names the invoice and the member.
  'GET /admin/v1/billing/invoices/{id}/pdf': {
    module: 'MOD-10',
    writes: [[], ['billing.invoice.download']],
    proof: `${BILLING}P-1043 (TRX-819): the receipt link writes one billing.invoice.download row naming the invoice and the member; a refused link writes none`,
  },
};

/**
 * P-1042 (TRX-818; survey P-1040, THR-55): the reads outside Member 360 that show a member's case,
 * report, appeal, escalation, dispute, media or member-filtered billing write `member.view` naming
 * each member shown; a refusal or an unknown id writes none. Each row names a plain test; the proofs
 * are checked whatever the module.
 */
const SAFETY_REPORTS = '../safety-reports/safety-reports.integration.test.ts › ';
const memberView = (module: Row['module'], proof: string): Row => ({
  module,
  writes: [[], ['member.view']],
  proof,
});
const BILLING_LIST_PROOF = `${BILLING}P-1042: billing lists filtered by user_id write member.view naming the member`;
const MEMBER_VIEW_READ_AUDITS: Record<string, Row> = {
  'GET /admin/v1/cases/{id}': memberView(
    'MOD-09',
    '../safety-cases/safety-cases.integration.test.ts › the list filters and the detail: member.view is written for the subject',
  ),
  'GET /admin/v1/reports/{id}': memberView(
    'MOD-09',
    `${SAFETY_REPORTS}P-1042 (TRX-818) M4: each detail open writes member.view for the reporter and the reported member; a 404 writes none`,
  ),
  'GET /admin/v1/appeals/{id}': memberView(
    'MOD-09',
    '../safety-appeals/safety-appeals.integration.test.ts › P-1042 (TRX-818) M4: each detail open writes member.view for the member; the list and a 404 write none',
  ),
  'GET /admin/v1/escalations/{id}': memberView(
    'MOD-13',
    '../meetups/escalations.integration.test.ts › P-1042 (TRX-818) M4: each detail open writes member.view for the member and the other member of a date; the queue and a 404 write none',
  ),
  'GET /admin/v1/billing/disputes/{id}': memberView(
    'MOD-10',
    '../billing/disputes.integration.test.ts › P-1042: opening a dispute or building its pack writes member.view for the member',
  ),
  'GET /admin/v1/billing/subscriptions': memberView('MOD-10', BILLING_LIST_PROOF),
  'GET /admin/v1/billing/transactions': memberView('MOD-10', BILLING_LIST_PROOF),
  'GET /admin/v1/billing/invoices': memberView('MOD-10', BILLING_LIST_PROOF),
  'GET /admin/v1/trials': memberView('MOD-10', BILLING_LIST_PROOF),
  'GET /admin/v1/media/{id}': memberView(
    'MOD-11',
    '../media-moderation/moderation.integration.test.ts › detail: the media, its cases, a preview of the reviewed rendition; 404 out of scope',
  ),
};

/** Every write under `/admin/v1` in the built admin document, as `METHOD /path{template}`. */
const adminWrites = (doc: { paths?: Record<string, unknown> }): string[] =>
  Object.entries(doc.paths ?? {})
    .filter(([path]) => path.startsWith('/admin/v1'))
    .flatMap(([path, item]) =>
      Object.keys(item as Record<string, unknown>)
        .filter((method) => ['post', 'put', 'patch', 'delete'].includes(method))
        .map((method) => `${method.toUpperCase()} ${path}`),
    )
    .sort();

describe('the App. E audit contract (MOD-01 API gate item 3)', () => {
  test('every admin write in the OpenAPI document has a row, and every row a write', () => {
    const doc = buildOpenApiDocument(testAppDeps(), 'admin');
    const writes = adminWrites(doc);
    // 141 on develop (123, MOD-09-API-09b's three risk writes (P-0499), P-0490's six
    // (MOD-09-API-06b), MOD-09-API-08's four ladder and appeal writes (P-0494) and MOD-09-API-09c's
    // five reason-code and macro writes (P-0501)), plus MOD-09-API-09's three abuse-rule writes
    // (P-0498).
    // Plus MOD-10-API-08a's refund write (P-0519).
    // Plus MOD-10-API-08b's two dispute writes (P-0520).
    // Plus MOD-10-API-08c's one write (P-0525).
    // Plus MOD-07-API-08's skip and cancel (P-0434).
    // Plus MOD-14-API-03's five support-inbox writes (P-0546).
    // Plus MOD-14-API-04's twelve help-centre and support-macro writes (P-0572).
    // Plus MOD-16-API-01's three legal writes (P-0575).
    // Plus MOD-15-API-02's 24 page, section and block writes (P-0571).
    // Plus MOD-16-API-01b's legal native review (P-0583).
    // Plus MOD-05-API-02's identifier search (P-0396).
    // Plus MOD-13-API-09's three safety-desk writes (P-0587).
    // Plus MOD-13-API-09b's reveal (P-0588).
    // Plus MOD-10-API-10a's offer publish, refused (P-0523).
    // Plus MOD-10-API-10b's three A19 writes (P-0524).
    // Plus MOD-10-API-10c's three A21 approval-gated changes (P-0528).
    // Plus MOD-05-API-04's eight member actions (P-0399).
    // Plus MOD-15-API-04's four settings and redirect writes (P-0579).
    // Plus MOD-05-API-05's four sanction writes: restrict, suspend and their lifts (P-0401).
    // Plus MOD-05-API-06's ban, unban and duplicate-resolution requests (P-0402).
    // Plus MOD-16-API-04's erase-now request (P-0624).
    // Plus MOD-16-API-03's export create and retry (P-0627).
    // Plus MOD-17-API-05's two incident writes (P-0656).
    // Plus MOD-15-API-08b's four waitlist writes (P-0645).
    // Plus MOD-16-API-05a's legal-hold place and release requests (P-0702).
    // Plus MOD-16-API-05b's four privacy request writes (P-0703).
    // Plus the privacy request reveal (P-0713).
    // Plus A18's dismiss-reports (P-0746).
    // Plus the privacy request withdrawal (P-0758).
    // Plus the birth-date rectification request (P-0757).
    // Plus the three privacy evidence writes: upload, complete and view (P-0759).
    // Plus MOD-17-API-04's IP rule create and change requests (P-0773).
    // Plus the detection proposal and dismissal (P-0781).
    // Plus MOD-10-API-10d's A19 billing and A23 revenue export requests (P-0529).
    // Plus MOD-15-API-05's three media library writes: upload, complete and edit (P-0769).
    // Plus MOD-15-API-06a's 36 A29 collection writes (P-0854): 11 each for FAQs and journal
    // articles, 10 for press items and their link check, a category edit, an author's create and
    // edit.
    // Plus MOD-15-API-06b's 33 (P-0855): 11 for stories and their withdrawal (12), 10 for jobs, 10
    // for investor documents and their finance sign-off (11).
    // Plus MOD-15-API-07's preview link (P-0856).
    // Plus MOD-15-WRK-01b's media reprocess (P-0857).
    // Plus P-0875's five A19 subscription actions: cancel, resume, pause, unpause and change.
    // Plus A23's payouts import (P-0876).
    // Plus MOD-15-API-09a's application edit and CV open (P-0859).
    // Plus A20's refund retry (P-0939).
    // Plus A35 research's 11 (P-0954): a study's create and edit, a task's add and edit, a
    // participant's add and edit, a session's start, save or completion and its task results, a
    // finding's add and edit.
    // Plus A35's research export (P-0963).
    // Plus A34's six (P-0955): a saved report's create, edit and delete, a schedule's create, edit
    // and delete.
    // Plus A34's export request (P-0965).
    // Plus A11's "Ask to re-verify" (P-0967, MOD-06 rule 23).
    // Plus MOD-15-API-06's investor document grant and its revocation (P-0871).
    // Plus P-1187's story photo promotion and removal.
    // Plus MOD-09's new-rule dry run (P-1205).
    // Plus global search with its term in the body (P-1282), a read.
    // Plus A27's ticket from feedback (P-1323, GAP-MOD14-43).
    // Plus a legal hold's review date (P-1322, GAP-MOD16-52).
    // Plus an admin's own push and SMS test destinations (P-1423, GAP-MOD11-02): four writes.
    expect(writes.length).toBe(381);
    expect(Object.keys(AUDIT_CONTRACT).sort()).toEqual(writes);
  });

  test("MOD-01's approval-gated rows are exactly the admin-access registry's executors", () => {
    // Nothing is queried: the registry is filled as the module is built.
    const database = createDatabase({
      url: 'postgres://contract@127.0.0.1:1/none',
      surface: 'admin',
      appEnv: 'local',
      max: 1,
    });
    const { approvalRegistry } = createAdminAccess({ appEnv: 'local', database });
    const verbs = Object.values(AUDIT_CONTRACT)
      .filter((row) => row.module === 'MOD-01' && row.executes)
      .map((row) => row.executes!);
    expect([...new Set(verbs)].sort()).toEqual(approvalRegistry.actions());
  });

  test('every Member 360 read in the OpenAPI document has a read-audit row, and every row a read', () => {
    const doc = buildOpenApiDocument(testAppDeps(), 'admin');
    const reads = Object.entries(doc.paths ?? {})
      .filter(([path]) => path.startsWith('/admin/v1/members/{id}'))
      .flatMap(([path, item]) =>
        Object.keys(item as Record<string, unknown>)
          .filter((method) => method === 'get')
          .map(() => `GET ${path}`),
      )
      .sort();
    expect(Object.keys(READ_AUDITS).sort()).toEqual(reads);
  });

  test('every audited MOD-10 billing read is a GET in the OpenAPI document', () => {
    const doc = buildOpenApiDocument(testAppDeps(), 'admin');
    for (const read of Object.keys(BILLING_READ_AUDITS)) {
      const path = read.slice('GET '.length);
      expect({
        read,
        get: Boolean((doc.paths?.[path] as Record<string, unknown> | undefined)?.get),
      }).toEqual({ read, get: true });
    }
  });

  test('P-1042: every member.view read is a GET in the OpenAPI document and names a plain test', async () => {
    const doc = buildOpenApiDocument(testAppDeps(), 'admin');
    const problems: string[] = [];
    for (const [read, row] of Object.entries(MEMBER_VIEW_READ_AUDITS)) {
      const path = read.slice('GET '.length);
      if (!(doc.paths?.[path] as Record<string, unknown> | undefined)?.get)
        problems.push(`${read}: no GET`);
      for (const proof of [row.proof].flat()) {
        const [file, name] = proof.split(' › ');
        if (!file?.endsWith('.test.ts') || !name || !(await testTitles(file)).has(name))
          problems.push(`${read}: no test(${JSON.stringify(name)}) in ${file}`);
      }
    }
    // Positive control: every row is read, and a title that is not there is not found.
    expect(Object.keys(MEMBER_VIEW_READ_AUDITS).length).toBe(10);
    expect((await testTitles('../billing/disputes.integration.test.ts')).has('no such test')).toBe(
      false,
    );
    expect(problems).toEqual([]);
  });

  test("each of MOD-01's rows names its proofs as plain, non-skipped tests", async () => {
    const problems: string[] = [];
    for (const [write, row] of [
      ...Object.entries(AUDIT_CONTRACT),
      ...Object.entries(READ_AUDITS),
      ...Object.entries(BILLING_READ_AUDITS),
    ]) {
      if (
        row.module !== 'MOD-01' &&
        row.module !== 'MOD-00' &&
        row.module !== 'MOD-05' &&
        row.module !== 'MOD-06' &&
        row.module !== 'MOD-10' &&
        row.module !== 'MOD-13' &&
        row.module !== 'MOD-14'
      )
        continue;
      for (const proof of [row.proof].flat()) {
        const [file, name] = proof.split(' › ');
        if (!file?.endsWith('.test.ts') || !name) {
          problems.push(`${write}: no test named`);
          continue;
        }
        const titles = await testTitles(file);
        if (!titles.has(name))
          problems.push(`${write}: no test(${JSON.stringify(name)}) in ${file}`);
      }
    }
    expect(problems).toEqual([]);
  });

  test('the sets of a row are sorted and distinct, so a reviewer reads one form', () => {
    for (const [write, row] of [
      ...Object.entries(AUDIT_CONTRACT),
      ...Object.entries(READ_AUDITS),
      ...Object.entries(BILLING_READ_AUDITS),
      ...Object.entries(MEMBER_VIEW_READ_AUDITS),
    ]) {
      for (const set of row.writes) expect({ write, set }).toEqual({ write, set: [...set].sort() });
      const keys = row.writes.map((set) => set.join(','));
      expect({ write, distinct: new Set(keys).size }).toEqual({ write, distinct: keys.length });
    }
  });
});
