import { describe, expect, test } from 'bun:test';

/**
 * MOD-05 API gate, rules 1–20 (plan §4.3; P-0636, TRX-420): each rule names the tests that prove
 * it, as `path › title` from the repository root. A title must be a plain `test(` in that file,
 * not skipped, `.todo`, `.if` or `.each`. Database and Redis tests run against PostgreSQL 16 and
 * Redis in CI.
 *
 * - `proof`: the tests on develop.
 * - `deferred`: a part no MOD-05 API task builds, with where it is recorded.
 *
 * The exit gate's other API items: the no-content proof of Member 360 is rule 5's row; the audit
 * rows are rules 3, 4 and 7; ban, unban, duplicates and export need a second admin (rules 13, 14,
 * 16 and the directory's export test); `403 restricted` comes from the shared member guard (rule
 * 9), whose helper is not yet published from `packages/entitlements` (GAP-MOD05-15). The audit
 * hash chain is proved under load by AUDIT_CHAIN; verifying it after a whole CI run is CI-side.
 */
interface Row {
  proof: string[];
  deferred?: string;
}

const MA = 'apps/api/src/modules/member-administration';
const DIRECTORY_IT = `${MA}/member-directory.integration.test.ts`;
const M360_IT = `${MA}/member-360.integration.test.ts`;
const M360B_IT = `${MA}/member-360-03b.integration.test.ts`;
const M360_CONTRACT = `${MA}/member-360.contract.test.ts`;
const ADMIN_IT = `${MA}/member-admin.integration.test.ts`;
const ACTIONS = `${MA}/member-actions.test.ts`;
const ACTIONS_IT = `${MA}/member-actions.integration.test.ts`;
const SANCTIONS = `${MA}/sanctions.test.ts`;
const SANCTIONS_IT = `${MA}/sanctions.integration.test.ts`;
const BANS = `${MA}/bans.test.ts`;
const BANS_IT = `${MA}/bans.integration.test.ts`;
const STANDING = `${MA}/standing.test.ts`;
const STANDING_IT = `${MA}/standing.integration.test.ts`;
const MASKING = `${MA}/domain/masking.test.ts`;
const ADMIN_GUARD = 'apps/api/src/platform/auth/admin.test.ts';
const MEMBER_GUARD = 'apps/api/src/platform/auth/member.test.ts';
const APPROVALS = 'apps/api/src/modules/admin-access/approvals.test.ts';
const EXPIRE_IT = 'apps/worker/src/jobs/restrictions-expire.integration.test.ts';

const AUDIT_CHAIN =
  'apps/api/src/modules/admin-access/audit.test.ts › the chain verifies after 1,000 concurrent writes';

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      `${ADMIN_GUARD} › runs session, status, permission, scope, IP, re-auth in that order`,
      `${ADMIN_GUARD} › a session refusal (revoked, idle, expired) stops before any other check`,
      `${ADMIN_IT} › 403: without users.pii.read; without a fresh step-up (reauth_required)`,
    ],
  },
  2: {
    proof: [
      `${DIRECTORY_IT} › scope (rule 2): a country grant sees its country, a city grant its city, no grant nothing`,
      `${DIRECTORY_IT} › scope none (rule 2): an admin with no country, city or global grant lists nobody and can export nobody`,
      `${M360_IT} › GET /members/{id}: out of scope, unknown or erased is 404, and nothing is audited`,
      `${ACTIONS_IT} › rule 2: an admin scoped to another country gets not_found and changes nothing`,
      `${ADMIN_IT} › memberInScope: in scope true, out of scope false, unknown or erased false (rule 2)`,
      `${SANCTIONS} › a member outside the admin scope is 404 and nothing is written (rule 2)`,
      `${BANS} › outside scope is 404 and nothing is asked (rule 2), for either duplicate account`,
    ],
  },
  3: {
    proof: [
      `${DIRECTORY_IT} › no directory page carries an unmasked personal field (rule 3)`,
      `${MASKING} › every personal field masked; age for the birth date`,
      `${ADMIN_IT} › reveal: each field unmasked, the window from admin.pii_reveal_seconds, no-store`,
      `${ADMIN_IT} › the audit row names the fields only, never a value (rule 3)`,
      `${ADMIN_IT} › 422: an unknown field, a repeated field, no field, no reason`,
      `${ADMIN_IT} › 403: without users.pii.read; without a fresh step-up (reauth_required)`,
      `${M360_IT} › row-level reveal: a device last_ip and a consent ip and user_agent; the audit row holds no value`,
    ],
  },
  4: {
    proof: [
      `${DIRECTORY_IT} › an e-mail or phone search finds the member and writes member.search.identifier with the query masked; a nickname search writes nothing (rule 4)`,
      `${DIRECTORY_IT} › GAP-MOD05-18: GET q refuses an e-mail or phone, whole or part, with a 422 that never repeats it; a nickname or last-8 id still answers`,
      `${MASKING} › a partial email or phone is null, so it searches nothing`,
      `${DIRECTORY_IT} › a typed % or _ in the nickname search is a character, not a wildcard`,
    ],
  },
  5: {
    proof: [
      `${M360_IT} › rule 5: no 03a answer carries a sensitive value, the location, a face template, a liveness reference, a password hash or a whole push token`,
      `${M360B_IT} › rule 5: no answer carries chat, intro or DM text, a preview, a Direct Spec note, a trusted contact or a check-in location`,
      `${M360B_IT} › trusted contacts are never present, to any role: a count only`,
      `${M360B_IT} › safety blocks: the other member only with cases.read; counts for everyone`,
      `${M360_CONTRACT} › no query names a column rule 5 forbids`,
      `${M360_CONTRACT} › a sensitive option set selects no option, only that it is answered`,
    ],
  },
  6: {
    proof: [
      `${M360_CONTRACT} › TAB_SOURCES is exactly the A10 Tables column of §3.2, part by part`,
      `${M360_CONTRACT} › every FROM and JOIN of every query is a table of its own part or a reference catalogue`,
      `${M360_CONTRACT} › each section declares exactly the tables its query reads, all of its tab's`,
      `${M360_CONTRACT} › a strict schema refuses a field the tab does not declare, at every level`,
      `${M360_IT} › every 03a tab: each section carries the seeded rows, masked, in its strict schema`,
      `${M360B_IT} › every 03b tab: each section carries the seeded rows, masked, in its strict schema`,
    ],
  },
  7: {
    proof: [
      `${M360_IT} › GET /members/{id}: the header and overview, masked, and exactly one member.view`,
      `${ADMIN_IT} › recordMemberView writes exactly one member.view row, with no before or after (rule 7)`,
      `${ADMIN_IT} › member.view rolls back with the read that failed`,
      `${ACTIONS} › changed fields leave out equal and absent values`,
      `${ACTIONS_IT} › rectify changes only account fields, audited with names masked`,
      AUDIT_CHAIN,
    ],
  },
  8: {
    proof: [
      `${ACTIONS_IT} › rule 8: content clear only empties fields, with a remove_content action`,
      `${ACTIONS} › rule 8: no birth date, no member text, and an empty rectify are refused`,
    ],
  },
  9: {
    proof: [
      `${SANCTIONS_IT} › restrict: the row, its ledger action, the status, N21 and one audit row; the guard reads the scope (rule 9)`,
      `${MEMBER_GUARD} › a restricted member is refused on a route their restriction covers, with its scope and end`,
      `${MEMBER_GUARD} › other scopes, no live restriction, or an active member: the route passes`,
      'apps/api/src/modules/messaging/send.integration.test.ts › rules 8 and 13: the last slot is taken once under a race; a restriction stops new threads, not replies',
      'packages/db/src/direct-specs.test.ts › a restriction from Direct Specs refuses; a prompt answer must be the target’s, approved',
      'apps/api/src/modules/messaging/direct-specs.test.ts › each refusal of the function has its answer; a block is a 404, never told',
      'apps/api/src/modules/groups/groups-messages.integration.test.ts › rules 10–12: a post refused: outside the group, invite-only, paused, admins only (rule 10), restricted (rule 11), too long or blank (rule 12), a reply elsewhere, a blocked owner',
      'apps/api/src/modules/discovery/deck.test.ts › restricted from discovery is 403 restricted before anything else',
      'apps/api/src/modules/discovery/reactions.integration.test.ts › a live restriction on discovery or new_conversations is 403 restricted; others allowed',
      'packages/db/src/spotlight.test.ts › eligible: verified Premium or Gold, active, visible, not opted out, not restricted',
      `${STANDING} › clears the cached entitlements, then sends both events`,
      `${SANCTIONS_IT} › a write that rolls back sends nothing: no N21 and no restriction`,
    ],
  },
  10: {
    proof: [`${SANCTIONS_IT} › lift a restriction with credit days: back to active (rule 10)`],
  },
  11: {
    proof: [
      `${SANCTIONS_IT} › suspend: sessions ended, profile hidden, web billing paused, N36 (rule 11)`,
      `${SANCTIONS} › a suspension: an offered number of days, or no end only under a permanent reason`,
      `${SANCTIONS_IT} › suspend needs a fresh step-up; a banned account takes no new sanction`,
    ],
  },
  12: {
    proof: [
      `${SANCTIONS_IT} › lift a suspension: status from what is still live, profile shown, billing resumed, lost days credited, N35 (rule 12)`,
      `${EXPIRE_IT} › an ended suspension: lifted, the account shown, credited, N35, audit and ledger; bans and future ends stay`,
      `${EXPIRE_IT} › two runs at once lift each sanction once`,
    ],
  },
  13: {
    proof: [
      `${BANS_IT} › rule 13: a ban waits for a second admin, then runs the stored change`,
      `${BANS} › a ban request is 202 with the approval, asking for exactly the reason code`,
      `${APPROVALS} › rule 32: the requester never decides their own request`,
      `${APPROVALS} › rule 36: past its expiry a request is not decidable and is left for the job`,
      `${APPROVALS} › rule 35: approval executes once, in one transaction, with every audit row`,
    ],
  },
  14: {
    proof: [
      `${BANS_IT} › rule 14: unban lifts the ban and what it set; another ban’s device stays banned`,
      `${SANCTIONS} › a ban is lifted only by the unban path (rule 14)`,
    ],
  },
  15: {
    proof: [
      `${SANCTIONS_IT} › reasons and durations are checked (rule 15); out of scope is 404`,
      `${SANCTIONS_IT} › rule 15: an under-18 reason is only a ban; restrict and suspend refuse the minor codes with 422`,
      `${BANS_IT} › rule 15: an under-18 finding is a ban: the minor reason is accepted and runs as a ban`,
      `${BANS} › bodies: same account twice, a ban without a reason code, a missing reason`,
    ],
  },
  16: {
    proof: [
      `${BANS_IT} › rule 16: a ban-evasion duplicate is banned; an innocent one is scheduled for deletion`,
      `${BANS} › a duplicate checks both accounts against users.merge and closes close_id`,
    ],
  },
  17: {
    proof: [
      `${ACTIONS_IT} › rule 17: a comp grant ends, recomputes the role and leaves no drift`,
      `${ACTIONS_IT} › rule 17 for an unverified member: the grant is kept, the plan waits, no drift`,
      `${ACTIONS} › a grant must end in the future (rule 17), then tells the member’s clients`,
    ],
  },
  18: {
    proof: [
      `${BANS_IT} › rule 18: a banned record takes no member action but a sign-out`,
      `${SANCTIONS_IT} › suspend needs a fresh step-up; a banned account takes no new sanction`,
    ],
  },
  19: {
    proof: [
      `${STANDING_IT} › an appeal opens an appeal case due within appeals.sla_hours, linked both ways`,
      `${STANDING_IT} › one appeal per sanction, also when two arrive at once`,
      `${STANDING_IT} › another member’s sanction is not_found; a sanction past the window is window_closed`,
      `${STANDING} › the appeal window closes exactly window_days after the sanction`,
    ],
  },
  20: {
    proof: [
      `${APPROVALS} › GAP-MOD01-10 a: a provider failure marks the request failed; a retry executes it once`,
      `${DIRECTORY_IT} › export: an erased member is 404 up front even within scope; a member erased before the approval makes it fail and queues nothing`,
    ],
  },
};

const ROOT = new URL('../../../../../', import.meta.url);

/** The titles of a file's plain `test(...)` calls (as in MOD-03's gate rules). */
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

describe("MOD-05's API gate: rules 1–20", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 20 }, (_, i) => i + 1),
    );
  });

  test('every rule is proven; none is deferred', () => {
    expect(rulesWhere((row) => row.proof.length === 0)).toEqual([]);
    expect(rulesWhere((row) => row.deferred !== undefined)).toEqual([]);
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
