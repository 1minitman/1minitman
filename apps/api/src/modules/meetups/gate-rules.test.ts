import { describe, expect, test } from 'bun:test';

/**
 * MOD-13 API gate, rules 1–30 (plan §4.3, exit gate "each have a passing test that names the
 * rule"; P-0848, TRX-622): each rule names the tests that prove it, as `path › title` from the
 * repository root. A title must be a plain `test(` in that file, not skipped, `.todo`, `.if` or
 * `.each`. Database tests run against PostgreSQL 16 in CI.
 *
 * - `proof`: the tests on this branch (empty only for a rule wholly pending).
 * - `pending`: a part of the rule whose proof waits on a named task or owner item.
 * - `note`: what a row does not cover, and where that is recorded.
 */
interface Row {
  proof: string[];
  pending?: string;
  note?: string;
}
const CS154 = 'packages/db/src/change-set-0154.test.ts';
const CS161 = 'packages/db/src/change-set-0161.test.ts';
const CS165 = 'packages/db/src/change-set-0165.test.ts';
const CS172 = 'packages/db/src/change-set-0172.test.ts';
const CS180 = 'packages/db/src/change-set-0180.test.ts';
const CS142 = 'packages/db/src/change-set-0142.test.ts';
const CJ = 'apps/worker/src/jobs/checkin-jobs.integration.test.ts';
const TCW = 'apps/worker/src/notifications/trusted-contacts.integration.test.ts';
const SLE = 'apps/worker/src/jobs/share-links-expire.integration.test.ts';
const SLP = 'apps/worker/src/jobs/safety-location-purge.integration.test.ts';
const SPU = 'apps/api/src/modules/meetups/share-page.test.ts';
const ESI = 'apps/api/src/modules/meetups/escalations.integration.test.ts';
const ESU = 'apps/api/src/modules/meetups/escalations.test.ts';
const TCU = 'apps/api/src/modules/meetups/trusted-contacts.test.ts';
const FBI = 'apps/api/src/modules/meetups/feedback.integration.test.ts';
const MU = 'apps/api/src/modules/meetups/meetups.test.ts';
const MSI = 'apps/api/src/modules/meetups/meetups-store.integration.test.ts';
const CS382 = 'packages/db/src/change-set-0382.test.ts';
const CON = 'packages/contracts/src/schemas/meetups.test.ts';
const AEI = 'apps/api/src/modules/meetups/admin-events.integration.test.ts';
const CS242 = 'packages/db/src/change-set-0242.test.ts';
const BSU = 'apps/api/src/modules/platform-config/application/bootstrap.test.ts';
const BSI = 'apps/api/src/modules/platform-config/bootstrap.integration.test.ts';

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      `${CS154} › rules 1 and 4 for both kinds: an inactive venue, a past start, an end before the start, a date with a capacity`,
    ],
  },
  2: {
    proof: [
      `${CS154} › a date: proposed with its invite expiry, the other person invited, and one date_invite message with the meet-up id only (rules 2, 4, 5)`,
    ],
  },
  3: {
    proof: [
      `${CS154} › a group event by the owner or an admin-role member, scheduled with the creator going; a plain member is refused, a non-member finds nothing (rules 3, 8)`,
    ],
    note: 'The date half (a participant of an open chat) is also change-set-0154 › a date is refused as a send is (title without the rule).',
  },
  4: {
    proof: [
      `${CS154} › rules 1 and 4 for both kinds: an inactive venue, a past start, an end before the start, a date with a capacity`,
      `${CS154} › a date: proposed with its invite expiry, the other person invited, and one date_invite message with the meet-up id only (rules 2, 4, 5)`,
    ],
  },
  5: {
    proof: [
      `${CS154} › a date: proposed with its invite expiry, the other person invited, and one date_invite message with the meet-up id only (rules 2, 4, 5)`,
      `${CS154} › answering a date: the invitee accepts or declines; the creator cannot answer their own; an expired invite is refused (rules 5, 7)`,
    ],
  },
  6: {
    proof: [
      `${CS154} › a new time: either person suggests a future one; the other accepts it and the meet-up moves (same length), the rest superseded; the proposer cannot accept their own (rule 6)`,
    ],
  },
  7: {
    proof: [
      `${CS154} › answering a date: the invitee accepts or declines; the creator cannot answer their own; an expired invite is refused (rules 5, 7)`,
    ],
  },
  8: {
    proof: [
      `${CS154} › a group event under its join rule: verified only, approval, and a capacity that counts going only (rule 8)`,
      `${CS154} › a group event by the owner or an admin-role member, scheduled with the creator going; a plain member is refused, a non-member finds nothing (rules 3, 8)`,
    ],
  },
  9: {
    proof: [
      `${CS161} › rule 9: accepting a date gives both people a check-in due at the end, answerable for checkin.response_minutes; a proposed date has none`,
      `${CS161} › rule 9: a new time moves the live check-ins and starts them over; an answered one stays; a cancel cancels them`,
    ],
  },
  10: {
    proof: [
      `${CS161} › rule 10: ok closes the check-in once it is due, never before; the other person’s stays; a member with no check-in finds nothing; an answer after the alert is taken`,
      `${CS161} › rule 10: a snooze moves due_at by checkin.snooze_minutes and respond_by after it, up to checkin.max_snoozes; never past respond_by or once alerted`,
    ],
  },
  11: {
    proof: [
      `${CJ} › rule 11 (P-0568): each active trusted contact gets one missed_checkin message, a contact still waiting for YES none; a second run adds nothing`,
      `${CJ} › rule 11: checkin.escalate: past respond_by with no answer, both alerted, one missed_checkin escalation each and a desk notice; an answered one and one still in time are left; a second run adds nothing`,
      // P-1431 (TRX-1206, GAP-MOD13-03): the last coarse area the alert carries.
      `${MSI} › P-1431 (rule 11): the coarse location on the member’s own check-in: snapped, replaced, kept by a snooze, need_help and help, cleared by ok; never failing the answer or the press`,
      `${CS382} › rule 11: a precise point is stored snapped to the 0.01-degree grid, on the actor’s own check-in only`,
      `${CS382} › rule 11: refused once answered ok; NULL clears it`,
    ],
  },
  12: {
    proof: [
      `${CS161} › rule 12: need_help escalates the check-in and raises one need_help escalation at once, without waiting for respond_by`,
    ],
  },
  13: {
    proof: [
      `${CS165} › rule 13: at most trusted_contacts.max live (ceiling 3), no live duplicate, never the member’s own number; a removed contact frees its place and its number`,
      `${TCU} › rule 13 and the bounds: over the cap or a duplicate is 409; the member’s own number or a bad number is 422`,
    ],
  },
  14: {
    proof: [
      `${CS165} › rule 14: an add waits for YES and queues exactly one outbound opt-in on the chosen channel`,
      `${TCW} › rule 14: an opt-in goes only to a contact still waiting for YES; any other text only to an active one; else suppressed`,
    ],
  },
  15: {
    proof: [
      `${CS180} › rule 15: STOP: every live contact with the number opts out, whichever member; shares revoked, queued messages suppressed, no confirmation of ours (Twilio replies); a removed contact is untouched`,
    ],
    note: "The one confirmation is Twilio's own reply (GAP-MOD13-21); no confirmation of ours is sent.",
  },
  16: {
    proof: [
      `${CS172} › rule 16: accepting gives each active contact of the creator one share and one date_shared message; a contact still waiting, or another member’s, none; expiry is the end plus the key`,
      `${CS172} › rule 16 is for dates only: an accepted group event with sharing on makes no share and no message`,
    ],
  },
  17: {
    proof: [
      `${TCW} › rule 17: the share expires share_link.expiry_hours_after hours after the meet-up ends`,
      `${SLE} › rule 17: revokes a live share past its expiry and a live share of a cancelled meet-up; a share in its window and one already revoked are untouched; a rerun changes nothing`,
    ],
  },
  18: {
    proof: [
      `${SPU} › rule 18: a live share: 200 with exactly the view’s fields, no-store, the hash looked up and one view counted`,
      `${SPU} › rule 18: after a missed check-in: the kind, the member’s number and the coarse area the view gives`,
      `${CS142} › rule 18: LG5 before a missed check-in: time, place and the match; no phone, no location`,
      `${CS142} › rule 18: LG5 after a missed check-in: the member’s verified number and a rounded coarse location`,
    ],
  },
  19: {
    proof: [
      `${SPU} › rule 19: unknown and malformed tokens are the same 404, with no-store; a malformed one reads nothing`,
      `${CS172} › rule 19: no link works before its token is minted; a minted one shows the page; a newer mint kills the older link`,
    ],
    note: "change-set-0142's and meetups-store's blocked-pair titles are MOD-12's rule 19, renamed by P-0848 so they cannot be read as this rule.",
  },
  20: {
    proof: [
      `${SLP} › rule 20 (DB-06 §5 row 9): past 30 days after the meet-up the location is deleted; before, kept; a second run changes nothing`,
    ],
    note: 'No member or public schema carries a member location (packages/contracts schemas/meetups.test.ts › describe rule 20).',
  },
  21: {
    proof: [
      `${ESI} › the row and the detail: the queue columns without a name, number or place; the cards with the last four digits only; rule 21: the country’s emergency number`,
      // P-0851 (merged 22 Dec 2026): `GET /v1/config` gives each country's emergency number.
      `${BSU} › MOD-13 rule 21 (P-0851): each country carries its emergency number, none when null, flagged when not confirmed`,
      `${BSI} › MOD-13 rule 21 (P-0851): each country’s emergency number on the member login: none, recorded but not confirmed, confirmed`,
    ],
    note: "LG5's read carries the country's emergency number since P-1366 (0365; GAP-MOD13-14 closed); showing it is the client's (MOD-13-WEB-01).",
  },
  22: {
    proof: [
      `${FBI} › rule 22: noshow and bad each write one signal against the other member, weighted by trust.signal_weights; great and ok write none`,
      `${FBI} › rule 22: feedback is private: each member reads their own row only; a block does not stop the signal`,
    ],
  },
  23: {
    proof: [
      `${ESI} › rule 23: acknowledge: sets acknowledged_at, appends acknowledged and writes escalation.acknowledge`,
      `${ESI} › rule 23: a timeline step: a note writes escalation.note.add; a status step escalation.status.update`,
      `${ESI} › rule 23: a timeline row is immutable: an update or a delete is refused (append-only trigger), for the admin login and the owner alike; the row is unchanged`,
    ],
  },
  24: {
    proof: [
      `${ESI} › reveal (rule 24): the member’s number, a contact’s number or the coarse area, one audit row per kind naming the field, never its value`,
    ],
  },
  25: {
    proof: [
      `${AEI} › rule 25: the events list gives group meet-ups only, never a date, within the admin’s scopes`,
    ],
  },
  26: {
    proof: [
      `${AEI} › rule 26: an admin cancel stores the admin, the reason code and the note, winds the event down (a pending proposal declined, a live share revoked, a scheduled check-in cancelled) and is audited with the members going; outside the scopes 404, once cancelled 409`,
      `${AEI} › rule 26: an admin cancel unpins the event’s group card; another event’s card stays pinned (P-1288)`,
    ],
    pending:
      "GAP-MOD13-06: rule 26's notify half is open: the members' notice of an admin cancel waits for the owner's wording (no placeholder copy, no inactive template); the members going are counted and audited (P-0849). The group's existing card shows the cancelled state and is unpinned by the cancel (P-1288)",
  },
  27: {
    proof: [
      `${CON} › venue writes can never say a venue is not a public place (rule 27)`,
      `${AEI} › rule 27: a venue is always a public place: no is_public_place field is accepted, and the table’s CHECK refuses false`,
    ],
  },
  28: {
    proof: [
      `${TCU} › rule 28: the number is never in a log line, even on a refusal`,
      `${SPU} › rule 28: without the service the page answers 503; the token is never logged`,
      `${ESU} › rule 28: a revealed coarse area never reaches a log line at any level, even when the events fail`,
    ],
  },
  29: {
    proof: [
      `${CS154} › rule 29: cancel_meetups_for_pair cancels only the actor’s open dates with that member, and the actor is always the caller`,
      `${MSI} › rule 29: cancelMeetupsForPair cancels the actor’s open dates with the other member only`,
      `${MU} › rule 29: cancelMeetupsForPair gives the number cancelled, and a refusal as its problem`,
      // P-0850 (merged 22 Dec 2026): MOD-09's block cancels the pair's open dates at finalize.
      `${CS242} › rule 29: finalize cancels exactly the pair’s open dates as member_cancelled, proposals declined, check-ins cancelled, shares revoked; a rerun changes nothing`,
      `${CS242} › rule 29: inside the undo window, or after an Undo, finalize cancels nothing`,
    ],
  },
  30: {
    proof: [
      `${ESI} › rule 30: a deactivated admin’s open escalations go to the admin picked where their scope covers them, else back to the desk; closed ones keep their assignee; a rerun moves none`,
    ],
  },
};

/**
 * What waits, and on what: the gate is claimed when this is empty. A task (P-…) or an owner item
 * (GAP-…); the first word of the row's `pending`, before any colon.
 */
const PENDING: Record<number, string> = {
  26: 'GAP-MOD13-06',
};

/**
 * Plan §8's items beyond the rules (P-1430, TRX-1205; as P-1422 and P-1427 did for MOD-11 and
 * MOD-15): each names the tests that prove it, or the owner item it waits on. Tasks, `pnpm check`
 * and the contract tests are CI's and the entries'. GAP-MOD13-05 (the trusted-contact texts) is a
 * launch item, not a gate item (coordinator, 1 Jan 2027, after P-1118), so it is not here.
 */
const GATE_ITEMS: Record<string, { proof: string[]; pending?: string }> = {
  "the meet-up notices' wording approved": {
    proof: [],
    pending:
      "GAP-MOD13-06: the owner's wording for the meet-up notices (the invite-expired notice, the EV6 prompt, the members' notice of an admin cancel), then MOD-11 seeds their codes (TRX-059)",
  },
  'seeded templates verified against a migrated database': {
    proof: [],
    pending:
      'GAP-MOD13-06: once the meet-up notice templates are seeded, a test checks them on a migrated database (none does today: P-1425 survey)',
  },
};

/**
 * What the gate still waits on (P-1430): the rules' PENDING and plan §8's items that name an
 * owner item or task. The gate is claimed only when this is empty.
 */
const GATE_WAITS = [
  ...Object.entries(PENDING).map(([rule, task]) => `rule ${rule}: ${task}`),
  ...Object.entries(GATE_ITEMS)
    .filter(([, row]) => row.pending !== undefined)
    .map(([item, row]) => `${item}: ${row.pending}`),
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

describe("MOD-13's API gate: rules 1–30", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 30 }, (_, i) => i + 1),
    );
  });

  test('every rule has proofs unless it is wholly pending; only the parts named in PENDING wait', () => {
    expect(
      Object.entries(GATE_RULES)
        .filter(([, row]) => row.proof.length === 0 && row.pending === undefined)
        .map(([rule]) => Number(rule)),
    ).toEqual([]);
    const waiting = Object.fromEntries(
      Object.entries(GATE_RULES)
        .filter(([, row]) => row.pending !== undefined)
        .map(([rule, row]) => [rule, row.pending!.split(/[\s:]/)[0]]),
    );
    expect(waiting).toEqual(
      Object.fromEntries(Object.entries(PENDING).map(([rule, task]) => [rule, task])),
    );
  });

  test('the gate is not claimed while anything waits: today GAP-MOD13-03 and GAP-MOD13-06', () => {
    // When rule 11's coarse location is built and the notices are worded and seeded, these go
    // and the list is empty: the gate can then be claimed (plan §8).
    expect(GATE_WAITS).toEqual([
      'rule 11: GAP-MOD13-03',
      'rule 26: GAP-MOD13-06',
      "the meet-up notices' wording approved: GAP-MOD13-06: the owner's wording for the meet-up notices (the invite-expired notice, the EV6 prompt, the members' notice of an admin cancel), then MOD-11 seeds their codes (TRX-059)",
      'seeded templates verified against a migrated database: GAP-MOD13-06: once the meet-up notice templates are seeded, a test checks them on a migrated database (none does today: P-1425 survey)',
    ]);
  });

  test("plan §8's items: each is proved by plain tests, or names the owner item it waits on", async () => {
    const problems: string[] = [];
    for (const [item, row] of Object.entries(GATE_ITEMS)) {
      if (row.proof.length === 0 && row.pending === undefined) problems.push(`${item}: no proof`);
      if (row.pending !== undefined && !/^GAP-MOD13-\d+:|^P-\d+:/.test(row.pending)) {
        problems.push(`${item}: pending names no owner item or task`);
      }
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
      // The exit gate: "a passing test that names the rule" (a wholly pending rule has none yet).
      if (
        row.proof.length > 0 &&
        !row.proof.some((proof) => namesRule(proof.split(' › ')[1] ?? '', Number(rule)))
      ) {
        problems.push(`rule ${rule}: no proof's title names it`);
      }
    }
    expect(problems).toEqual([]);
  });
});
