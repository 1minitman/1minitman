import { describe, expect, test } from 'bun:test';

/**
 * MOD-07 API gate, rules 1–27 (plan §4.3; P-0634, TRX-418): each rule names the tests that prove
 * it, as `path › title` from the repository root. A title must be a plain `test(` in that file,
 * not skipped, `.todo`, `.if` or `.each` (MOD-03's gate map, the format copied). Database and Redis
 * tests run against PostgreSQL 16 and Redis in CI.
 *
 * - `proof`: the tests that prove the rule.
 * - `deferred`: a part no MOD-07 task builds yet, with where it is recorded (non-blocking, as the
 *   coordinator ruled on 17 Dec 2026).
 */
interface Row {
  proof: string[];
  deferred?: string;
}

const D = 'apps/api/src/modules/discovery';
const DB = 'packages/db/src/discovery.test.ts';
const GATE_DB = 'packages/db/src/mod07-gate.test.ts';
const C075 = 'packages/db/src/change-set-0075.test.ts';
const C194 = 'packages/db/src/change-set-0194.test.ts';
const RI = `${D}/reactions.integration.test.ts`;
const SQI = `${D}/spec-quota.integration.test.ts`;
const SQ = `${D}/application/spec-quota.test.ts`;
const DK = `${D}/deck.test.ts`;
const DKI = `${D}/deck.integration.test.ts`;
const LK = `${D}/likes.test.ts`;
const LKI = `${D}/likes.integration.test.ts`;
const SP = `${D}/spec-profile.test.ts`;
const SPI = `${D}/spec-profile.integration.test.ts`;
const ST = `${D}/status.test.ts`;
const STI = `${D}/status.integration.test.ts`;
const PR = `${D}/presence.test.ts`;
const RR = `${D}/http/reaction-routes.test.ts`;
const SRV = `${D}/infrastructure/redis-served-set.test.ts`;
const REPLAY = `${D}/application/reaction-replayer.test.ts`;
const SW = 'apps/worker/src/jobs/spotlight.integration.test.ts';
const SPLAN = 'apps/worker/src/jobs/spotlight-plan.test.ts';
const SDB = 'packages/db/src/spotlight.test.ts';
const FR = 'apps/worker/src/jobs/feed-refill.integration.test.ts';
const RL = 'apps/api/src/platform/rate-limit/rate-limit.integration.test.ts';
const CONTRACT = 'packages/contracts/src/schemas/discovery.test.ts';

const BELOW_ACTIVE = `${DB} › a Like or Somewhat below ACTIVE is refused (42501, hint black_badge); nothing is written`;
const PASS_OPEN = `${DB} › a Pass is open to an unverified member: pass_count, undo window, cooldown, history`;
const LIKE_MATCH = `${DB} › a Like is recorded; the reverse Like makes a match with its intro session`;
const PAIR_LOCK = `${DB} › rules 1 and 6, the pair lock: Likes sent both ways at once make exactly one match for every pair`;
const EXCLUSIONS = `${C194} › every rule 12 exclusion removes its candidate, and its near twin stays`;
const SEE_WHO = `${LK} › with likes.see_who: names and photos; the received reactions shown are marked seen and the badge cleared`;

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      `${DB} › rule 1, the replay check comes before the role check: a replay after a demotion returns the original`,
      `${DB} › rule 1, the role check comes before the block check: a Like below ACTIVE on a blocked pair is the role refusal`,
      `${DB} › rule 1, the order of TR §8.4 in the function: replay, role, block, pair lock, upsert, other side, match, intro session`,
      PAIR_LOCK,
      `${C075} › P23: a direct insert is refused (record_reaction is the only writer), even toward a member who blocked them`,
      `${DB} › a refusal leaves the caller's transaction usable`,
    ],
  },
  2: {
    proof: [
      `${DB} › a replay of the same client_reaction_id returns the original outcome and writes nothing`,
      `${RI} › a replay of the same client id: the first answer, no second outbox row, no event`,
      `${RI} › a replayed Pass answers its Undo deadline again`,
      `${SQI} › a replay of a known client id spends nothing, even at the cap`,
    ],
  },
  3: {
    proof: [
      BELOW_ACTIVE,
      PASS_OPEN,
      `${RI} › a Like without the Black Badge: 403 entitlement B0, the pending action captured, no reaction`,
    ],
  },
  4: {
    proof: [
      `${DB} › a blocked pair is refused both ways, for a Pass too (42501)`,
      `${RI} › blocked either way answers exactly as an unknown target, 404 (P-1017, MOD-09 rule 12); self is 422 self`,
    ],
  },
  5: {
    proof: [
      LIKE_MATCH,
      `${DB} › Somewhat + Like is a maybe; a later Like on both sides upgrades the same match`,
      `${DB} › rule 5: Somewhat + Somewhat is a maybe, with its intro session`,
      `${DB} › a Pass on someone who liked you makes no match`,
      `${RI} › a mutual Like is a match: the answer, match.created to both, N03 to both`,
      `${RI} › Somewhat then Like is a maybe (maybe.created, no N03); two Likes upgrade it to a match`,
    ],
  },
  6: {
    proof: [PAIR_LOCK, `${RI} › a reaction on a pair already matched: no N03 again, no event`],
  },
  7: {
    proof: [
      LIKE_MATCH,
      `${RI} › a mutual Like is a match: the answer, match.created to both, N03 to both`,
      `${GATE_DB} › A24 item 6: the seeds read the caps 25 and 50 and a 24-hour intro window; no intro or Maybe value is 48 hours`,
    ],
  },
  8: { proof: [PASS_OPEN, EXCLUSIONS] },
  9: {
    proof: [
      `${DB} › inside undo_until the Pass is undone: pass_count down, cooldown gone, history undo`,
      `${DB} › after undo_until the toast is refused (22023); Rewind still works`,
      `${DB} › a Like cannot be undone`,
      `${RI} › Undo inside the window is 200; after it, or twice, 409`,
      `${RI} › Rewind is Gold: 200 after the window for SUPER; 403 entitlement D15 Gold otherwise`,
    ],
  },
  10: {
    proof: [
      `${SQI} › BASIC: 25 first reactions, the 26th is 402 with the Black Badge upsell and writes nothing`,
      `${SQI} › ACTIVE: 50 first reactions, then 402 with the Premium upsell`,
      `${SQI} › CLASSIC and SUPER: no limit, never refused, still counted`,
      `${SQI} › a new local day starts from zero, and yesterday’s reaction does not cover today`,
      `${SQI} › two first reactions at once with one view left: one is 402, the count stays at the cap`,
      `${SQI} › two reactions to the same target at once spend once`,
      `${SQI} › from Redis; after a flush it re-seeds from usage_counters; with Redis down, the database`,
      `${DB} › daily_spec_cap() per role matches the seeded config keys and the entitlement matrix`,
      `${RI} › profiles.timezone, else the country zone, else UTC`,
    ],
  },
  11: {
    proof: [
      `${DK} › rule 11: at the cap, 402 quota_exhausted with the reaction route’s body`,
      `${SQ} › Black Badge for unverified roles, Premium for verified Free (rule 11)`,
      `${SQI} › BASIC: 25 first reactions, the 26th is 402 with the Black Badge upsell and writes nothing`,
    ],
  },
  12: {
    proof: [
      EXCLUSIONS,
      `${C194} › verified_only and active_this_week apply only when the viewer sets them`,
      `${C194} › the viewer’s own show_me: a woman who wants women is left out for a viewer who wants men, and kept for one who wants both`,
      `${C194} › a missing preferences row is no filter on that side`,
      `${C194} › deal-breakers apply only with the flag, through dealbreaker_match_count()`,
      `${C194} › international: only the viewer’s chosen countries, never their own distance`,
      `${C194} › the 0007 guard itself: as A’s session (app_api), asking for B is refused even when B has no candidates; A for A is not`,
    ],
  },
  13: {
    proof: [
      `${C194} › rule 13 order: Spotlight, shared specs, last-active bucket, band; finer facts never decide`,
      `${C194} › the limit is clamped to the deck’s 50 and never below 0`,
      `${DK} › the query’s order is kept: the deck never re-sorts (rule 13 is decided in the database)`,
      `${DK} › a page skips what was served today; refill under three pages (P-1183)`,
      `${DK} › serves 10 ranked cards, adds them to the served set, caches the rest`,
      `${DK} › with feed.refill (P-0622, P-1183): queued when a page leaves under three pages; a short list serves what it holds; inline only when there is no list`,
      `${DK} › P-1183: stale-while-revalidate: a list past 15 minutes is served and refilled; another day’s list is rebuilt inline`,
      `${DK} › P-1183: the remainder is written over the list it was read from only; a refill written meanwhile is kept, and no card repeats in the day or escapes the live recheck`,
      `${FR} › queued tabs are rebuilt into the deck’s list; recent ones skipped; junk dropped`,
      `${SRV} › add, has, per member and per day, with a 48-hour expiry set once`,
      `${RI} › a card not served (today or yesterday) is 404; a served set that cannot answer is 503`,
    ],
  },
  14: {
    proof: [
      EXCLUSIONS,
      `${SP} › an Incognito member opens only for someone they liked or matched`,
      `${SPI} › a pass from them is not a like: an Incognito member who passed on the viewer stays hidden`,
      `${PR} › "active now" is online only`,
      `${PR} › an invisible member with the entitlement has no live key; without it they show online`,
    ],
  },
  15: {
    proof: [
      `${DK} › rule 15: a band, never a distance; the bands come from config, else the seed`,
      `${C194} › coarse facts only: last-active buckets and distance bands, none for a hidden distance`,
      `${SPI} › the profile row as the viewer may see it, with a distance from coarse points`,
    ],
  },
  16: {
    proof: [
      `${DK} › rule 16: scarcity with real counts below the threshold only, and only with a city`,
      `${DK} › scarcity below the threshold; ES1 reasons; config integers`,
      `${DKI} › scarcity counts only verified, active members who joined the city this week`,
    ],
  },
  17: {
    proof: [
      `${DK} › rule 17: international needs Gold; with no other market open it is "Opening soon", never empty`,
      `${DKI} › another live market, and the waitlist outside the member’s country (as changes)`,
      `${C194} › international: only the viewer’s chosen countries, never their own distance`,
      `${GATE_DB} › rule 17: international is Gold only, at most 5 countries in the seeded entitlement`,
      `${GATE_DB} › rule 17: the table itself refuses a sixth country for one member, and keeps five`,
    ],
  },
  18: {
    proof: [
      `${SP} › a full profile needs ACTIVE or a paid tier`,
      `${SP} › the profile: photos signed in order (one that will not sign left out), interests, a band, sensitive specs only with both consents`,
      `${SP} › below the Black Badge, or an unknown viewer: 403 entitlement with the B0 upsell, and the target is never read`,
    ],
    deferred:
      'GAP-MOD07-35: paid profile sections await a source shape; ACTIVE-tier fields proven (SP:100/114/133); P-0425, P-0431, TRX-235 Q3',
  },
  19: {
    proof: [
      `${LK} › without likes.see_who: kind, time and no image; never an identity (GAP-MOD07-31)`,
      SEE_WHO,
      `${CONTRACT} › a blurred item carries no identity`,
    ],
  },
  20: {
    proof: [
      `${LK} › sort and kinds need likes.sort_filter (403, upsell Premium); with it the saved filter fills what is not asked`,
      `${LK} › a saved filter is ignored once likes.sort_filter has lapsed: the defaults apply and the saved one is not read`,
      `${LKI} › received: newest first, with the reaction; blocked and restricted senders and people I reacted to are out`,
    ],
  },
  21: {
    proof: [
      SEE_WHO,
      `${LKI} › seen marks only my received reactions, once; the summary counts per kind and what is new`,
      `${LKI} › the match read: only for its two people; the other’s card; seen marked on my side only`,
      `${C075} › mark_match_seen: the caller’s own column on a match they are in, and nothing on another`,
      `${LK} › the match and the other member’s card; the read marks it seen`,
    ],
  },
  22: {
    proof: [
      `${SPI} › hide: gone from the spec read and from the deck source; unhide brings both back; repeats are fine`,
      `${SPI} › hide and unhide refuse an unknown member and a blocked pair (either way) alike (P-1020); hide refuses self; an unblocked member is hidden and shown again (the control)`,
      `${SP} › hidden and shown again; a member that cannot be hidden or is unknown is 404`,
      `${LKI} › near and specs order differently from new; an inactive sender is neither listed nor counted; a hidden one still is (rule 22)`,
    ],
  },
  23: {
    proof: [
      `${SW} › schedule: every eligible member a turn in each rotation, Gold first, spread over the local window`,
      `${SW} › start: a due turn goes live once, with N09, its counter and the live set`,
      `${SW} › start: an ineligible member is skipped, a cancelled turn stays cancelled, a missed one is skipped`,
      `${SDB} › eligible: verified Premium or Gold, active, visible, not opted out, not restricted`,
      `${SPLAN} › turn n is on the nth weekday listed, at most the rotations and at most three`,
    ],
  },
  24: {
    proof: [
      `${ST} › Invisible without the entitlement (or with no entitlements at all) is refused with the Gold upsell, nothing saved`,
      `${ST} › with the entitlement Invisible is saved; the other presences need none`,
      `${ST} › the note is checked on status_note in the member’s language; a block_inline match is refused`,
      `${ST} › a note over 40 characters, an unknown presence or an extra field never reach the service`,
      `${STI} › the seeded contact-detail rule refuses a phone number, a handle or a link, records the hit, and saves nothing`,
    ],
  },
  25: {
    proof: [
      `${RR} › reactions.user limits all three routes together (rule 25)`,
      `${RL} › the seeded policies load with their seeded values`,
      `${RL} › every seeded policy is enforced by its key: request N allowed, N+1 refused`,
    ],
  },
  26: {
    proof: [
      `${RI} › a replay of the same client id: the first answer, no second outbox row, no event`,
      `${RI} › a replay after the hour boundary still gives one N01`,
      `${RI} › an outbox replay still answers after the target became unavailable`,
      `${STI} › the member saves both fields on their own profile; a replay changes nothing; a PUT without a note clears it`,
      `${REPLAY} › replays a Like or Somewhat with the idempotency key as its client id`,
    ],
  },
  27: {
    proof: [
      `${GATE_DB} › discovery_candidates() reads the pool through idx_profiles_geo and seq-scans none of the big tables`,
    ],
    deferred:
      'GAP-MOD07-36: enforcing the deck budget and the EXPLAIN check in CI (CI enforcement, owner-reserved; see GAP-MOD19-08/09); the p95 is measured by `pnpm --filter @1minitman/db bench:deck` and recorded in P-0634',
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

describe("MOD-07's API gate: rules 1–27", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 27 }, (_, i) => i + 1),
    );
  });

  test('every rule has a proof; the deferred parts are exactly rule 18’s paid sections and rule 27’s CI check', () => {
    expect(rulesWhere((row) => row.proof.length === 0)).toEqual([]);
    expect(rulesWhere((row) => row.deferred !== undefined)).toEqual([18, 27]);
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
