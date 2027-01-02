import { describe, expect, test } from 'bun:test';
/**
 * MOD-15 API gate, rules 1–23 (plan §4.3; the API gate of §8: "the contract tests of §4.1 and the
 * validator tests of §4.3 are green"; P-0937, TRX-712): each rule names the tests that prove it, as
 * `path › title` from the repository root, as MOD-12's gate does (P-0833). A title must be a plain
 * `test(` in that file, not skipped, `.todo`, `.if` or `.each`. Database tests run against
 * PostgreSQL 16 in CI.
 *
 * - `proof`: the tests on this branch.
 * - `pending`: a part of the rule whose proof waits on a named task (its pull request not merged).
 * - `note`: what a row does not cover, and where that is recorded.
 *
 * The board stays "API in progress" until OPS-01 (task 15) and a staging publish run, which are
 * the owner's (§8, the API gate); this file is the rules' half. OPS-01's code is P-1128 (TRX-902:
 * the Cloudflare Pages deployer behind `site.publish`'s port, apps/worker/src/site); what remains
 * is the owner's: the tokens, the site-only workflow (P-1129) and the staging run.
 *
 * Ruling on that evidence (coordinator, 27 Dec 2026): the staging publish run counts only when its
 * `cms_publish_runs` row is `succeeded` within 5 minutes AND its `deployment_id` is set and does
 * not start with `placeholder-` (the in-memory placeholder's ids, apps/worker/src/site/
 * placeholders.ts, which answers only in local, dev and test and refuses in staging and
 * production). This file checks test titles, not run records: the reviewer checks that row.
 *
 * P-1427 (TRX-1202; coordinator, 1 Jan 2027), as P-1422 did for MOD-11: those two items are in
 * GATE_ITEMS as pending, each naming what closes it, so this file says the gate waits while they
 * are open (GATE_WAITS). No test in the repository can prove them: they are the owner's settings
 * and a run on staging. Each entry goes when its evidence is recorded.
 */
interface Row {
  proof: string[];
  pending?: string;
  note?: string;
}
const CMS = 'apps/api/src/modules/cms/cms.integration.test.ts';
const VAL = 'apps/api/src/modules/cms/validator.test.ts';
const CON = 'apps/api/src/modules/cms/content.test.ts';
const MED = 'apps/api/src/modules/cms/media.test.ts';
const PUB = 'apps/api/src/modules/cms/publishing.integration.test.ts';
const SCI = 'apps/api/src/modules/cms/stories-careers-investors.integration.test.ts';
const COL = 'apps/api/src/modules/cms/collections.integration.test.ts';
const SET = 'apps/api/src/modules/cms/cms-settings.integration.test.ts';
const EXP = 'apps/worker/src/jobs/media-expiry.integration.test.ts';
const GRA = 'apps/api/src/modules/investor-grants/investor-grants.integration.test.ts';
const RET = 'apps/worker/src/jobs/cms-retention.integration.test.ts';
const WLI = 'apps/api/src/modules/waitlist/waitlist.integration.test.ts';
const WLA = 'apps/api/src/modules/waitlist/waitlist-admin.integration.test.ts';
const CAR = 'apps/api/src/modules/careers/careers.integration.test.ts';
const RED = 'apps/api/src/modules/redirect-events/redirect-events.integration.test.ts';
const MNT = 'apps/api/src/modules/public-forms/maintenance-gate.app.test.ts';
const CS237 = 'packages/db/src/change-set-0237.test.ts';
const CS292 = 'packages/db/src/change-set-0292.test.ts';
const BLK = 'packages/contracts/src/schemas/cms-blocks.test.ts';

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      `${CMS} › rules 1 and 2: draft → review → approved → published; a later edit is a new draft and the snapshot keeps serving`,
    ],
    note: `The website serves only live snapshots: ${PUB} › TRX-630: the export is live snapshots only, behind the build token, no-store with an ETag.`,
  },
  2: {
    proof: [
      `${CMS} › rule 2: the approver is not the last editor; a step the workflow refuses is 409; early or stale is refused`,
    ],
  },
  3: {
    proof: [
      `${CMS} › rule 3: a pcm page publishes only after a native review; an en row needs none`,
      `${VAL} › rule 3: a pcm row falling back to English needs its English row published`,
      `${COL} › rule 3: a pcm FAQ needs its native review before it publishes`,
    ],
  },
  4: {
    proof: [
      `${CMS} › rule 4: block content is checked against its schema; undefined and legacy kinds are refused`,
      `${VAL} › rule 4: inline content within its schema, and no raw HTML anywhere`,
    ],
  },
  5: {
    proof: [
      `${CMS} › rule 5: at most two ink bands and exactly one h1 source, at save and at publish`,
      `${CON} › rule 5: two ink bands at most, exactly one h1 source; a missing block is reported`,
    ],
  },
  6: {
    proof: [
      `${VAL} › rule 6: media exists, is current, has alt text, and a person photo has consent`,
      `${MED} › rule 6: alt text unless decorative, a licence reference, consent, a release`,
      // P-0930 (TRX-705, #988, merged): media.expiry reads the live snapshot too.
      `${EXP} › P-0930: a live block whose draft no longer names the expired file but whose live snapshot does is taken down`,
      `${EXP} › P-0930: a live page whose snapshot's inline section names the expired file is taken down; one whose snapshot does not is left`,
    ],
    note: `An expired file takes live content down: ${EXP} › Q3: body use of an expired file takes the item down with an unpublish run; a cover image only tells the editor; a second run adds nothing.`,
  },
  7: {
    proof: [
      `${VAL} › rule 7: a figure names its source and a past date`,
      `${CS292} › rule 7: a proof_trio figure older than 90 days, or with no as_of, is left out of the export; fresh ones stay in order`,
      `${CS292} › rule 7: when every figure is stale the proof_stats key is dropped, never exported empty; the block stays`,
      `${CS292} › rule 7: company_facts keeps only its fresh facts, and is not exported at all once every fact is stale`,
    ],
    note: 'cities.stats is not in the content export (the website reads cities through markets); nothing to hide there (P-0937).',
  },
  8: {
    proof: [`${VAL} › rule 8: a story needs both partners, active consent and its reference`],
    note: `Withdrawal: ${SCI} › a withdrawal takes every locale of the story offline, each with its own revision, run and audit row; ${RET} › stories.withdraw: a partner withdrawal takes the story and its other locales offline, with a revision and a run; run again, nothing. The 410 page is the website's (MOD-15-WEB).`,
  },
  9: {
    proof: [
      `${CMS} › rule 9: a page with prices needs a content.review_legal approver; rule 13: a redirect chain is refused`,
      `${VAL} › rule 9: prices and legal pages need a legal approver; safety pages a safety approver`,
      `${COL} › rule 9: a safety article needs a content.review_safety approver`,
    ],
  },
  10: {
    proof: [
      `${CMS} › rule 10: the offers switch is the feature flag; with it on, an offer page passes`,
      `${VAL} › rule 10: no offer content while offers are off; never a prize draw`,
      `${COL} › rule 10: an FAQ about the offer does not publish while offers are off`,
    ],
  },
  11: {
    proof: [
      `${VAL} › rule 11: banned terms, prices, caps, the intro window and the Black Badge claims`,
    ],
  },
  12: {
    proof: [`${VAL} › rule 12: a job needs its closing date`],
    note: `A closed job leaves the site: ${RET} › careers.close: a live job past closes_at is archived with a run; its applications get 12 or 24 months; run again, nothing.`,
  },
  13: {
    proof: [
      `${CMS} › rule 9: a page with prices needs a content.review_legal approver; rule 13: a redirect chain is refused`,
      `${COL} › a press logo needs its permission; a published release slug change leaves a 301 (rule 13)`,
    ],
  },
  14: {
    proof: [
      `${SET} › rule 14: maintenance goes to a second admin; one request at a time; the approval writes it`,
      `${SET} › rule 14 with P-1429: an emergency number in the setting is refused before any request`,
    ],
  },
  15: {
    proof: [
      `${MED} › rule 15: every key is the API’s own, under cms/`,
      `${CS237} › rule 15: only the CMS’s own keys; a member’s media key is refused`,
    ],
  },
  16: {
    proof: [
      `${VAL} › rule 16: a coverage item needs a working https link`,
      `${COL} › rule 16: coverage publishes only after a working link check; a new URL clears it`,
    ],
  },
  17: {
    proof: [
      `${SCI} › rule 17 (Q5): figures publish only after a finance sign-off, which any edit clears`,
      `${VAL} › rule 17 (Q6): a gated document uses internal-only media; a public one may not`,
      // P-0871 (TRX-646, #985, merged): the time-limited signed link from an approved grant.
      `${GRA} › a grant: the address only hashed, W09 queued with the link token sealed, audited; the link opens the file, each open counted`,
      `${GRA} › a revocation: audited with its reason; the link then answers expired; a second is illegal_state`,
    ],
  },
  18: {
    proof: [`${WLI} › a live city answers city_live and stores nothing (rule 18)`],
  },
  19: {
    proof: [
      `${WLA} › rule 19 invite: 503 without the invite life; then only a confirmed entry of a beta city, nothing sent`,
    ],
  },
  20: {
    proof: [
      `${CAR} › rule 20 and [WEB W30]: a closed job, an external-apply job, the same address within 30 days, and a CV not clean are refused; nothing is written or queued`,
      `${CAR} › rule 20: a clean CV opens as a signed attachment after a reason, audited as a reveal; one not clean stays closed`,
      `${CAR} › rule 20: no status change ever queues an e-mail to the applicant, a rejection included (only W06 and W07, at apply)`,
    ],
  },
  21: {
    proof: [
      `${RED} › MOD-15 rule 21: counts land with no IP, and a second batch adds to the same day`,
      `${RED} › MOD-15 rule 21: 422 for an IP or any other extra field, a bad tag, too many rows; nothing stored`,
    ],
    note: 'The /get edge function itself (no cookie) is the website’s (MOD-15-WEB-02).',
  },
  22: {
    proof: [`${MNT} › MOD-15 rule 22: a website form pauses; the exempt safety report does not`],
  },
  23: {
    proof: [
      `${BLK} › rule 23: the plans blocks never accept a typed price; prices come from GET /public/v1/plans`,
    ],
  },
};

/** What waits, and on which task: the rules' half of the gate is claimed when this is empty. */
const PENDING: Record<number, string> = {};

/**
 * Plan §8's items beyond the rules (P-1427): each names the tests that prove it, or the task it
 * waits on. Tasks 1–13, the contract tests of §4.1, `pnpm contracts:generate` and `pnpm check` are
 * CI's and the entries' (P-1424 survey); these two are not provable by a test here.
 */
const GATE_ITEMS: Record<string, { proof: string[]; pending?: string }> = {
  'task 15 (MOD-15-OPS-01) merged': {
    proof: [],
    pending:
      "MOD-15-OPS-01: the owner's hosted settings and tokens for website publishing (its code is P-1128 and P-1129)",
  },
  'a page published through the API, its cms_publish_runs row succeeded on staging': {
    proof: [],
    pending:
      'MOD-15-OPS-01: a staging publish run succeeded within 5 minutes with a deployment_id not starting placeholder- (ruling of 27 Dec 2026)',
  },
};

/**
 * What the gate still waits on, by the task that closes it (P-1427): the rules' PENDING and plan
 * §8's items that name a task. The gate is claimed only when this is empty.
 */
const GATE_WAITS = [
  ...Object.entries(PENDING).map(([rule, task]) => `rule ${rule}: ${task}`),
  ...Object.entries(GATE_ITEMS)
    .filter(([, row]) => row.pending !== undefined)
    .map(([item, row]) => `${item}: ${row.pending}`),
];

const ROOT = new URL('../../../../../', import.meta.url);

/** The titles of a file's plain `test(...)` calls (as in MOD-12's gate rules). */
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

describe("MOD-15's API gate: rules 1–23", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 23 }, (_, i) => i + 1),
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

  test('the gate is not claimed while anything waits: today MOD-15-OPS-01 and the staging publish run', () => {
    // When the owner's settings and the staging run are recorded, their GATE_ITEMS entries go and
    // this list is empty: the gate can then be claimed (plan §8).
    expect(GATE_WAITS).toEqual([
      "task 15 (MOD-15-OPS-01) merged: MOD-15-OPS-01: the owner's hosted settings and tokens for website publishing (its code is P-1128 and P-1129)",
      'a page published through the API, its cms_publish_runs row succeeded on staging: MOD-15-OPS-01: a staging publish run succeeded within 5 minutes with a deployment_id not starting placeholder- (ruling of 27 Dec 2026)',
    ]);
  });

  test("plan §8's items: each is proved by plain tests, or names the task it waits on", async () => {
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

  test('each proof is a plain, non-skipped test in the named file, and names its rule', async () => {
    const problems: string[] = [];
    for (const [rule, row] of Object.entries(GATE_RULES)) {
      for (const proof of row.proof) {
        const [path, title] = proof.split(' › ');
        if (!path || !title || !(await testTitles(path)).has(title)) {
          problems.push(`rule ${rule}: ${proof}`);
        }
      }
      if (!row.proof.some((proof) => namesRule(proof.split(' › ')[1] ?? '', Number(rule)))) {
        problems.push(`rule ${rule}: no proof's title names it`);
      }
    }
    expect(problems).toEqual([]);
  });
});
