import { describe, expect, test } from 'bun:test';

/**
 * MOD-14 API gate, rules 1–22 (plan §4.3, §8; P-0638, TRX-422): each rule names the tests that
 * prove it, as `path › title` from the repository root. A title must be a plain `test(` in that
 * file, not skipped, `.todo`, `.if` or `.each` (MOD-03's checker). Database tests run against
 * PostgreSQL 16 in CI.
 *
 * - `proof`: the tests on develop.
 * - `pending`: the open pull request that brings the rest of the rule; its proofs are added here
 *   when it merges, and the gate is claimed after that.
 * - `deferred`: a part no MOD-14 API task builds, with where it is recorded. A rule with no proof
 *   at all is deferred whole (coordinator rulings, 18 Dec 2026).
 */
interface Row {
  proof: string[];
  pending?: string;
  deferred?: string;
}

const M = 'apps/api/src/modules';
const HELP_IT = `${M}/help/help.integration.test.ts`;
const HELP_ADMIN_IT = `${M}/help-admin/help-admin.integration.test.ts`;
const SUPPORT_IT = `${M}/support/support.integration.test.ts`;
const INBOX_IT = `${M}/support/admin-support.integration.test.ts`;
const SAFETY_VISIBILITY = `${M}/support/safety-visibility.test.ts`;
const INBOX_ISOLATION = `${M}/support/inbox-isolation.test.ts`;
const FORMS = `${M}/public-forms/public-forms.test.ts`;
const FORMS_TOKEN = `${M}/public-forms/domain/token.test.ts`;
const MAINTENANCE_APP = `${M}/public-forms/maintenance-gate.app.test.ts`;
const CONTACT = `${M}/contact/contact.test.ts`;
const CONTACT_IT = `${M}/contact/contact.integration.test.ts`;
const WEB_FORM_BOUNDARY = `${M}/contact/web-form-boundary.test.ts`;
const SCAN_IT = 'apps/worker/src/jobs/web-uploads-scan.integration.test.ts';
// The routing job of P-0640 (#625, migrations 0198 and 0199).
const ROUTE_IT = 'apps/worker/src/jobs/contact-route.integration.test.ts';
const ROUTING = 'apps/worker/src/contact/routing.test.ts';
const DB = 'packages/db/src';

const GATE_RULES: Record<number, Row> = {
  // Member help reads: the live revision of a published article; another locale falls back to en.
  1: {
    proof: [
      `${HELP_IT} › rule 1 in three locales: the live revision, else English with fallback`,
      `${HELP_IT} › rule 1: an edit in review never shows; archived or expired articles do not`,
    ],
  },
  // Publish needs a review date and a second person; safety needs content.review_safety; pcm and
  // fr need a native review; the database refuses a published row with no review date.
  2: {
    proof: [
      `${HELP_ADMIN_IT} › the two-person rule: the last editor cannot approve or publish (403)`,
      `${HELP_ADMIN_IT} › a safety article: approve without content.review_safety is 403, with it OK`,
      `${HELP_ADMIN_IT} › pcm needs a native review: approve without it is 409, after it OK; en has none`,
      `${HELP_ADMIN_IT} › fr needs a native review as pcm does: approve without it is 409, after it OK (rule 2)`,
      `${HELP_ADMIN_IT} › the database refuses a published article with no last_reviewed_at (ck_help_reviewed, rule 2)`,
    ],
  },
  // One vote per member per article; the counters move with the vote.
  3: {
    proof: [
      `${HELP_IT} › rule 3: one vote per member or visit; changing it moves the counters; counted once when concurrent`,
    ],
  },
  // reply_due_at from support.first_response_hours; the first agent reply sets first_response_at.
  4: {
    proof: [
      `${SUPPORT_IT} › open: a new ticket with its first-reply target (rule 4); a repeat answers the original; the open one is reused`,
      `${INBOX_IT} › a reply: the agent’s display name, first response and pending member, audited, the member told`,
      `${INBOX_IT} › a second reply leaves the first response time alone`,
    ],
  },
  // Internal notes never reach a member route or a member push.
  5: {
    proof: [
      `${SUPPORT_IT} › rules 5 and 7: notes never reach the member; the agent shows by display name only`,
      `${INBOX_IT} › a note: audited, and never on the member’s side`,
      `${DB}/change-set-0139.test.ts › a member reads their own tickets and their messages, never an internal note`,
    ],
  },
  // A member's own tickets only; another member's id answers 404 on every route.
  6: {
    proof: [
      `${SUPPORT_IT} › rule 6: every ticket route answers 404 for another member’s ticket`,
      `${DB}/change-set-0143.test.ts › post_support_message: a member cannot post on another member's ticket (P0002)`,
    ],
  },
  // The agent is shown by display_name only.
  7: {
    proof: [
      `${SUPPORT_IT} › rules 5 and 7: notes never reach the member; the agent shows by display name only`,
      `${INBOX_IT} › a reply: the agent’s display name, first response and pending member, audited, the member told`,
    ],
  },
  // A member message → pending_agent; an agent reply → pending_member; Solve sets solved_at.
  8: {
    proof: [
      `${SUPPORT_IT} › rule 8: a reply waits for the agent; solved reopens; closed or merged answers ticket_closed`,
      `${INBOX_IT} › a reply: the agent’s display name, first response and pending member, audited, the member told`,
      `${INBOX_IT} › patch: status, priority, topic and assignee with If-Match, each audited; no change writes nothing`,
    ],
  },
  // Merge: the same member, merged_into_id written, never into itself.
  9: {
    proof: [
      `${INBOX_IT} › merge: the same member only, never into itself; the source closes`,
      `${INBOX_IT} › merge: never into a closed or merged target; never across contact addresses`,
      `${INBOX_IT} › a merged ticket never reopens: PATCH answers 409, and so does a reply`,
    ],
  },
  // Safety tickets go to trust and safety; the inbox never opens report evidence or chats.
  10: {
    proof: [
      `${INBOX_IT} › safety: trust and safety (cases.read, no support.tickets) lists and works safety tickets only; every other ticket is 404`,
      `${INBOX_IT} › safety: a support agent without cases.read sees no safety ticket; an admin with both sees every kind`,
      `${SAFETY_VISIBILITY} › the inbox: trust and safety alone sees covered safety tickets only; support alone none`,
      `${INBOX_ISOLATION} › the support module names only its own tables: no evidence, chat or conversation table`,
      `${INBOX_ISOLATION} › the support module imports no other module but admin access and notifications`,
      `${INBOX_ISOLATION} › no support route path leads to evidence, a report, a conversation or a chat`,
    ],
  },
  // The composer's warning is the console's.
  11: {
    proof: [],
    deferred:
      'the composer warning on "password" or "code" is the console’s: MOD-14-ADM-01, A27 acceptance (coordinator, 18 Dec 2026)',
  },
  // Queue order: priority descending, then created ascending.
  12: { proof: [`${INBOX_IT} › queue: priority first, then oldest; filters; pages by position`] },
  // The public form pipeline: every check, no CAPTCHA.
  13: {
    proof: [
      `${FORMS} › wrong content type 415, a missing or foreign origin 403`,
      `${FORMS} › the token: missing 422, forged or for another form 404, too old 410`,
      `${FORMS} › a filled honeypot looks accepted and reaches nothing`,
      `${FORMS} › sent sooner than the minimum time: 409 cooldown with until`,
      `apps/api/src/app.test.ts › a public body over 64 KiB is 413 payload_too_large with the limit`,
      `${FORMS_TOKEN} › tags go; text, a lone < and non-strings stay; kept keys are untouched`,
      `${FORMS} › Idempotency-Key is required, and a replay answers the first result once`,
      `${FORMS} › public.forms: the eleventh post in an hour from one caller is refused`,
      `${FORMS} › a good form: accepted after the minimum time, with HTML stripped and the token kept`,
    ],
  },
  // Maintenance: 503 maintenance with Retry-After, except the exempt safety report.
  14: {
    proof: [
      `${FORMS} › rule 14: maintenance answers 503 with Retry-After, except an exempt form`,
      `${MAINTENANCE_APP} › MOD-15 rule 22: a website form pauses; the exempt safety report does not`,
      `${CONTACT} › open in maintenance while the contact form answers 503`,
    ],
  },
  // A contact needs a name and an address; a safety report does not (ck_contact_identity).
  15: {
    proof: [
      `${CONTACT_IT} › an anonymous safety report is allowed and sends nothing; an anonymous contact is refused`,
      `${CONTACT} › 422 for a missing name or address, a safety kind, a long topic or message, a bad address`,
    ],
  },
  // SR-n, urgent for under_18 and threats_violence, sla_due_at from the two keys (the trigger).
  16: {
    proof: [
      `${CONTACT_IT} › an urgent safety report with an address: SR-n, urgent, an SLA, pending evidence kept, W05`,
      `${CONTACT_IT} › a held report is stored with routed_to held_rate_limit, unrouted and unacknowledged`,
      `${CONTACT_IT} › a safety report is due by the two SLA keys: urgent from .urgent, any other from .normal (rule 16)`,
    ],
  },
  // Routing at submit: the worker job `contact.route_submissions` (P-0640, #625; 0198, 0199).
  17: {
    proof: [
      `${ROUTE_IT} › support: one web_form ticket with the message first, linked to the submission`,
      `${ROUTE_IT} › a safety report with an address: one safety ticket; not urgent, no case`,
      `${ROUTE_IT} › an urgent safety report: the safety ticket and one safety_escalation case, due at its SLA`,
      `${ROUTE_IT} › data_request and the other contact kinds stay new and unrouted (GAP-MOD14-34)`,
      `${ROUTING} › support: a web_form ticket; every other contact kind, data_request included: nothing`,
      `${ROUTING} › safety with an address: a safety ticket, and the case when urgent`,
    ],
    deferred:
      'data_request → privacy_requests waits for MOD-16’s intake (GAP-MOD14-34); the urgent admin notification is the MOD-09 case port’s (GAP-MOD14-35) (coordinator, 18 Dec 2026)',
  },
  // Responses echo nothing personal; the safety report answers its reference only.
  18: {
    proof: [
      `${CONTACT} › 202 with the SR reference only; who and when sealed; anonymous: no ticket, no W05`,
      `${CONTACT} › 202 W-n: the row first, the truncated address, the extra fields sealed, W04 queued`,
    ],
  },
  // The web form never changes an account and never releases data.
  19: {
    proof: [
      `${WEB_FORM_BOUNDARY} › the form modules write and read only their own tables: contact_submissions and web_uploads`,
      `${WEB_FORM_BOUNDARY} › the form modules import no other module but the form pipeline and the site settings`,
      `${WEB_FORM_BOUNDARY} › storage only presigns an upload: no download, read or signed link to a stored object`,
    ],
    deferred: 'the website side (W33, W34) is the website gate’s (coordinator, 18 Dec 2026)',
  },
  // Uploads: usable only when clean; EXIF stripped; caps of 3 (contact) and 5 (safety).
  20: {
    proof: [
      `${CONTACT} › uploads: a file not yet clean is 409 media_not_ready; clean ones are attached and recorded`,
      `${CONTACT} › exactly the cap: three clean files on a contact form are taken`,
      `${CONTACT} › exactly the safety cap: five clean evidence files are taken, a sixth is refused (rule 20)`,
      `${CONTACT} › uploads: the cap, a repeat, an unknown, a used or a wrong-purpose file is 422`,
      `${SCAN_IT} › scan marks clean files: a JPEG loses its metadata outside production, a PNG is kept as it is`,
      `${SCAN_IT} › in production an image stays pending even when the scanner says clean; a PDF is marked clean`,
    ],
    deferred:
      'the production image sanitiser (EXIF strip) is not built, so a production image stays pending and is never usable (GAP-MOD14-58, blocks the module exit)',
  },
  // The stored ip_prefix is truncated; no full IP.
  21: {
    proof: [
      `${CONTACT_IT} › a contact submission: W-n, the truncated address only, retention, uploads, W04`,
      'apps/api/src/platform/observability/ip-prefix.test.ts › IPv4 is truncated to /24 and IPv6 to /48 (MOD-00 rule 10)',
    ],
  },
  // No personal data to analytics; W34 loads no third-party script.
  22: {
    proof: [],
    deferred:
      'analytics and third-party scripts are the website’s: the website gate, MOD-14-WEB-03 (coordinator, 18 Dec 2026)',
  },
};

const ROOT = new URL('../../../../../', import.meta.url);

/** The titles of a file's plain `test(...)` calls (as in MOD-02's and MOD-03's gate rules). */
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

const rulesWhere = (keep: (row: Row) => boolean) =>
  Object.entries(GATE_RULES)
    .filter(([, row]) => keep(row))
    .map(([rule]) => Number(rule));

describe("MOD-14's API gate: rules 1–22", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 22 }, (_, i) => i + 1),
    );
  });

  test('the rules still open are exactly those waiting on an open pull request or deferred whole', () => {
    expect(rulesWhere((row) => row.proof.length === 0)).toEqual([11, 22]);
    expect(rulesWhere((row) => row.pending !== undefined)).toEqual([]);
    expect(rulesWhere((row) => row.deferred !== undefined)).toEqual([11, 17, 19, 20, 22]);
  });

  test('each proof is a plain, non-skipped test in the named file', async () => {
    const problems: string[] = [];
    for (const [rule, row] of Object.entries(GATE_RULES)) {
      for (const proof of row.proof) {
        const [path, title] = proof.split(' › ');
        if (!path || !title || !(await testTitles(path)).has(title)) {
          problems.push(`rule ${rule}: ${proof}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });
});
