import { describe, expect, test } from 'bun:test';
/**
 * MOD-12 API gate, rules 1–24 (plan §4.3, exit gate "each have a passing test that names the
 * rule"; P-0833, TRX-607): each rule names the tests that prove it, as `path › title` from the
 * repository root. A title must be a plain `test(` in that file, not skipped, `.todo`, `.if` or
 * `.each`. Database tests run against PostgreSQL 16 in CI.
 *
 * - `proof`: the tests on this branch.
 * - `pending`: a part of the rule whose proof waits on a named task.
 * - `note`: what a row does not cover, and where that is recorded.
 */
interface Row {
  proof: string[];
  pending?: string;
  note?: string;
}
const ADI = 'apps/api/src/modules/groups/groups-admin.integration.test.ts';
const ADU = 'apps/api/src/modules/groups/groups-admin.test.ts';
const CRI = 'apps/api/src/modules/groups/groups-create.integration.test.ts';
const CRU = 'apps/api/src/modules/groups/groups-create.test.ts';
const CS135 = 'packages/db/src/change-set-0135.test.ts';
const CS240 = 'packages/db/src/change-set-0240.test.ts';
const INI = 'apps/api/src/modules/groups/groups-invites.integration.test.ts';
const INU = 'apps/api/src/modules/groups/groups-invites.test.ts';
const MAI = 'apps/api/src/modules/groups/groups-manage.integration.test.ts';
const MAU = 'apps/api/src/modules/groups/groups-manage.test.ts';
const MEI = 'apps/api/src/modules/groups/groups-membership.integration.test.ts';
const MEU = 'apps/api/src/modules/groups/groups-membership.test.ts';
const MSI = 'apps/api/src/modules/groups/groups-messages.integration.test.ts';
const MSU = 'apps/api/src/modules/groups/groups-messages.test.ts';
const RDU = 'apps/api/src/modules/groups/groups-reads.test.ts';
const STI = 'apps/api/src/modules/groups/groups-store.integration.test.ts';
const SYU = 'apps/api/src/modules/groups/groups-system-messages.test.ts';

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      `${RDU} › rule 1: with groups.enabled off both answer 404 feature_disabled and nothing is read`,
      `${CRU} › rules 1 and 2: flag off 404; no right to own (Free, Verified) 403 with the Premium upsell`,
      `${INU} › rule 1: the flag off is 404 feature_disabled; no service is 503; a malformed id is 422`,
      `${MAU} › rule 1: the flag off is 404 feature_disabled; no service is 503; a malformed id is 422`,
      `${MEU} › rule 1: the flag off is 404 feature_disabled; no service is 503; a malformed id is 422`,
      `${MSU} › rule 1: the flag off is 404 feature_disabled; no service is 503; a malformed id is 422`,
      `${ADU} › rule 1 (member-facing): with groups.enabled off every staff write still answers and reaches the store, and no member gets group.updated`,
      `${SYU} › rule 1 (member-facing): with groups.enabled off the card is still written and read back, and no member gets a frame`,
      `${MSU} › rule 1, member-facing (P-0834): a post and a delete reach only the audience members with groups.enabled on; one with it off gets no group.message.new or .deleted frame`,
    ],
    note: "DECIDED (api-coordinator, 22 Dec 2026): rule 1 is member-facing. With groups.enabled off every member route is 404 and no frame reaches a member (staff writes and MOD-13's cards still write, so moderation goes on). Every group frame is gated per recipient: system and admin frames (P-0833), post, delete and reaction frames (P-0834).",
  },
  2: {
    proof: [
      `${CRI} › rule 2: groups.own_max of the role, read in the database: Premium owns one, Free none; two at once make one`,
      `${CRU} › rules 1 and 2: flag off 404; no right to own (Free, Verified) 403 with the Premium upsell`,
    ],
  },
  3: {
    proof: [
      `${CRI} › rule 3: a name the contact CHECK refuses is a refusal, never an error; Gold owns more than one`,
      `${CRU} › rules 3 and 4: the abuse rules on the name and on each owner rule; nothing is written`,
    ],
  },
  4: {
    proof: [
      `${CRU} › rules 3 and 4: the abuse rules on the name and on each owner rule; nothing is written`,
    ],
    note: "The 140-character description and the five 3–80-character rules are the contract's (packages/contracts schemas/groups.test.ts › create: name 3–40, description ≤ 140, …).",
  },
  5: {
    proof: [
      `${CRI} › rules 5–7: in review, with its owner, rules in order and a group_review case due after media.review_sla_hours`,
    ],
  },
  6: {
    proof: [
      `${CRI} › rules 5–7: in review, with its owner, rules in order and a group_review case due after media.review_sla_hours`,
      `${STI} › browse, topic, search, near and mine: what is listed and in which order (rules 6, 8, 19)`,
    ],
  },
  7: {
    proof: [
      `${CRI} › rules 5–7: in review, with its owner, rules in order and a group_review case due after media.review_sla_hours`,
    ],
  },
  8: {
    proof: [
      `${MEI} › rule 8: public joins at once (count + 1); ask waits; a repeat answers itself; leave (count − 1) and rejoin`,
      `${STI} › browse, topic, search, near and mine: what is listed and in which order (rules 6, 8, 19)`,
    ],
  },
  9: {
    proof: [
      `${MEI} › rule 9: joins racing for the last place make one member; the count never passes the cap`,
      `${MEI} › rule 9 at cap − 1: a second join waits on the group lock and then finds the group full`,
    ],
  },
  10: {
    proof: [
      `${MSU} › rules 10 and 12: a post refused: the post rule and the entitlement (rule 10), the limits, the abuse rules (rule 12) and each definer refusal`,
      `${MSI} › rules 10–12: a post refused: outside the group, invite-only, paused, admins only (rule 10), restricted (rule 11), too long or blank (rule 12), a reply elsewhere, a blocked owner`,
    ],
  },
  11: {
    proof: [
      `${MSI} › rules 10–12: a post refused: outside the group, invite-only, paused, admins only (rule 10), restricted (rule 11), too long or blank (rule 12), a reply elsewhere, a blocked owner`,
    ],
  },
  12: {
    proof: [
      `${MSU} › rule 12: a body the abuse evaluator blocks is 422 safety_filter and never reaches the store; one over the limit is refused by the definer`,
      `${MSU} › rules 10 and 12: a post refused: the post rule and the entitlement (rule 10), the limits, the abuse rules (rule 12) and each definer refusal`,
      `${MSI} › rules 10–12: a post refused: outside the group, invite-only, paused, admins only (rule 10), restricted (rule 11), too long or blank (rule 12), a reply elsewhere, a blocked owner`,
    ],
  },
  13: {
    proof: [
      `${MSI} › rules 13 and 14: a post counts one unread for each other member; a retry answers the original; a client id from another group is refused`,
    ],
  },
  14: {
    proof: [
      `${MSI} › rules 13 and 14: a post counts one unread for each other member; a retry answers the original; a client id from another group is refused`,
    ],
    note: '"Muted get no push" has nothing to prove until group pushes exist (GAP-MOD12-37): no push is sent to any member, muted or not.',
  },
  15: {
    proof: [
      `${INI} › rule 15: matched and chatted are invited (N31); strangers, unmatched, requests, blocks, members and repeats are skipped with reasons`,
      `${INI} › rule 15: matches unmatched, blocked or ended by moderation and conversations closed by a block or moderation are no tie, in invites and candidates; banned and deleted are unavailable (no invite, no N31); expires_at follows groups.invite_expiry_days`,
    ],
  },
  16: {
    proof: [
      `${INI} › rule 16: accept joins past the ask and invite rules (count + 1); only the invitee; once; decline; expiry`,
    ],
  },
  17: {
    proof: [
      `${MEI} › rule 17: leave sets left with its left_at and lowers the count once; a pending request withdrawn leaves the count alone`,
    ],
  },
  18: {
    proof: [
      `${MAI} › edit: owner only, the version, rule 18 back to review, active↔paused only, rules replaced, the name CHECK`,
    ],
  },
  19: {
    proof: [
      `${MSI} › rule 19: a blocked pair is hidden both ways: no message, no unread, no frame, no reaction`,
      `${MSI} › reach and rule 19 edges: a group in review or removed is not found; a blocked reactor is not counted; a reply to or a read at a blocked sender is refused`,
      `${CS135} › reads: browsing, invite-only and review hidden, members and managers, rule 19 blocked pairs`,
    ],
  },
  20: {
    proof: [
      `${MSI} › rule 20 and GAP-MOD12-36: reactions only from groups.reaction_set, refused while it is not set; one per member; removal always works`,
      // P-0834 (GAP-MOD12-41): the group.message.reaction frame, each member's own counts.
      `${MSI} › rule 20 and GAP-MOD12-41 (P-0834): a reaction sends each member of the audience their own counts, never to the actor, a member blocked with the sender or one with groups.enabled off; a failed publish never fails the reaction`,
      `${MSU} › rule 20 and GAP-MOD12-41 (P-0834): a reaction set or removed sends each recipient its own counts as group.message.reaction; none to a recipient with groups.enabled off; a frame failure never fails the reaction`,
      `${CS240} › rule 20 and rule 19: each recipient’s own counts: a reactor blocked with them is left out; a member blocked with the sender and the actor get no row`,
    ],
  },
  21: {
    proof: [
      `${ADI} › scope (rule 21): global, the country (city, else owner), the city; out of scope is 404 and not listed`,
    ],
  },
  22: {
    proof: [`${CS135} › rule 22: the admin API reads every group_messages column but the body`],
  },
  23: {
    proof: [
      `${STI} › rule 23: keyset pages neither skip nor repeat, equal keys included, in browse and near`,
    ],
  },
  24: {
    proof: [
      `${MSU} › rule 24: no message body reaches a log, on a post, a refusal or a store failure`,
    ],
  },
};

/** What waits, and on which task: the gate is claimed when this is empty. */
const PENDING: Record<number, string> = {};

const ROOT = new URL('../../../../../', import.meta.url);

/** The titles of a file's plain `test(...)` calls (as in MOD-08's gate rules). */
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

describe("MOD-12's API gate: rules 1–24", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 24 }, (_, i) => i + 1),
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

  test('each proof is a plain, non-skipped test in the named file, and names its rule', async () => {
    const problems: string[] = [];
    for (const [rule, row] of Object.entries(GATE_RULES)) {
      for (const proof of row.proof) {
        const [path, title] = proof.split(' › ');
        if (!path || !title || !(await testTitles(path)).has(title)) {
          problems.push(`rule ${rule}: ${proof}`);
        }
      }
      // The exit gate: "a passing test that names the rule".
      if (!row.proof.some((proof) => namesRule(proof.split(' › ')[1] ?? '', Number(rule)))) {
        problems.push(`rule ${rule}: no proof's title names it`);
      }
    }
    expect(problems).toEqual([]);
  });
});
