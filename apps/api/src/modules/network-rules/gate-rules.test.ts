import { describe, expect, test } from 'bun:test';
/**
 * MOD-17 API gate, rules 1–18 (plan §4.3; §8 "rules 1–18 covered"; P-0944, TRX-719): each rule
 * names the tests that prove it, as `path › title` from the repository root, in the MOD-12 pattern
 * (`groups/gate-rules.test.ts`). A title must be a plain `test(` in that file, not skipped, `.todo`,
 * `.if` or `.each`. Database tests run against PostgreSQL 16 in CI.
 *
 * - `proof`: the tests on this branch.
 * - `pending`: a part of the rule whose proof waits on a named task. A rule with no proof at all
 *   waits whole (`whole: true`): nothing it describes is built yet.
 * - `note`: what a row does not cover, and where that is recorded.
 *
 * Rulings (api-coordinator, 24 Dec 2026): rules 2 and 4 cite their API halves. The API gate's
 * staging simulation needs a credential-stuffing threshold (GAP-MOD17-07, owner): pending the
 * owner, not provable in CI.
 *
 * Rulings (coordinator, 27 Dec 2026; P-1120, TRX-894): MOD-17-WRK-01 (`ip_rules.sync`) and
 * MOD-17-API-06 (the WAF page) are built behind Cloudflare ports. Rules 2 and 4 are proved on our
 * side against the recording Cloudflare fake (the approval files the sync run; the run pushes,
 * deletes and converges); rules 16 and 18 are proved whole by their tests. The leg at the real
 * Cloudflare (the owner's token, MOD-17-OPS-01) is not an API-gate item: it is an exit-gate staging
 * proof under MOD-17-OPS-01, so nothing waits here.
 */
interface Row {
  proof: string[];
  pending?: string;
  whole?: true;
  note?: string;
}
const NR = 'apps/api/src/modules/network-rules/network-rules.integration.test.ts';
const ND = 'apps/api/src/modules/network-rules/network-detections.integration.test.ts';
const NI = 'apps/api/src/modules/network-incidents/network-incidents.integration.test.ts';
const NIU = 'apps/api/src/modules/network-incidents/network-incidents.test.ts';
const NT = 'apps/api/src/modules/network-traffic/network-traffic.integration.test.ts';
const NL = 'apps/api/src/modules/network-live/network-live.integration.test.ts';
const NLU = 'apps/api/src/modules/network-live/network-live.test.ts';
const IPI = 'apps/api/src/platform/ip-rules/ip-rules.integration.test.ts';
const IPU = 'apps/api/src/platform/ip-rules/ip-rules.test.ts';
const OBS = 'apps/api/src/platform/observability/observe.test.ts';
const SD = 'apps/worker/src/jobs/security-detect.integration.test.ts';
const CSD = 'packages/contracts/src/schemas/security-detect.test.ts';
const CNR = 'packages/contracts/src/schemas/admin-network-rules.test.ts';
const RLA = 'packages/db/src/rate-limit-approval.test.ts';
const AMU = 'apps/api/src/modules/admin-access/admin-management.test.ts';
const NW = 'apps/api/src/modules/network-waf/network-waf.integration.test.ts';
const WS = 'apps/worker/src/jobs/ip-rules-sync.integration.test.ts';
const WE = 'apps/worker/src/edge/cloudflare.test.ts';

const GATE_RULES: Record<number, Row> = {
  1: {
    proof: [
      `${NR} › rule 1: network.read lists and cannot ask; security.ip_lists asks`,
      `${ND} › rule 1: network.read lists detections and responses and cannot propose or dismiss`,
      `${NT} › rule 1: each read needs network.read`,
      `${NL} › rule 1: the stream needs network.read; a relay that cannot subscribe is a 503, not an empty stream`,
      `${NL} › rule 1 (#831 review): a session.revoked for this tab’s own session ends the stream, as in the admin hub`,
      `${NL} › rule 1 (#831 review): network.read is asked again on every heartbeat; once it is removed the stream ends`,
      `${NL} › rule 1 (#831 review): when the access check itself fails, the stream ends (fail closed)`,
      `${NW} › rule 1: the WAF page needs network.read`,
    ],
    note: 'security.incidents, its reason and step-up: network-incidents.integration.test.ts (its titles predate the rule numbers).',
  },
  2: {
    proof: [
      `${NR} › rules 1–3: a deny rule is asked (202), refused to the requester as approver, written on a second holder's approval, listed; audit rows mask the network`,
      `${ND} › rules 2 and 7: a block proposed by network.respond links the detection at once; approved by a holder of security.ip_lists it writes the rule; the responder cannot approve`,
      `${NR} › rule 2: an approved create, update or removal files one ip_rules.sync run in the same transaction`,
      `${WS} › rule 2: an approved scope-all deny rule is pushed by the next run, tagged as ours; cf_rule_id and synced_at are recorded`,
    ],
    note: 'At Cloudflare within 60 s: the approval files the run, which the run-request poller starts within seconds; proved against the fake. The real Cloudflare leg is an exit-gate staging proof under MOD-17-OPS-01 (ruling of 27 Dec 2026).',
  },
  3: {
    proof: [
      `${NR} › rule 3: a deny rule without an expiry, beyond 90 days or in the past is 422; an allow rule needs none; a non-canonical network is 422`,
      `${NR} › rules 1–3: a deny rule is asked (202), refused to the requester as approver, written on a second holder's approval, listed; audit rows mask the network`,
    ],
  },
  4: {
    proof: [
      `${IPI} › rule 4, no restart: an expired or removed rule stops refusing; a new one starts`,
      `${IPU} › rule 4: an expired rule stops refusing at once, inside the cache window; a new rule waits for the window`,
      `${NR} › rules 4 and 5: a live deny rule's expiry is changed and the rule removed, each through approval; a removed rule cannot be changed again`,
      `${WS} › rule 4: an expired and a removed rule are deleted at Cloudflare and cf_rule_id cleared; a rerun calls nothing`,
    ],
    note: 'Proved against the Cloudflare fake; the real Cloudflare leg is an exit-gate staging proof under MOD-17-OPS-01 (ruling of 27 Dec 2026).',
  },
  5: {
    proof: [
      `${NR} › rule 5: with a security incident open, a live deny rule is still removed through approval`,
      `${NR} › rules 4 and 5: a live deny rule's expiry is changed and the rule removed, each through approval; a removed rule cannot be changed again`,
    ],
  },
  6: {
    proof: [
      `${CNR} › rule 6: an IP rule is allow or deny; a challenge rule or a challenge response is refused`,
    ],
    note: 'No CAPTCHA anywhere: challenge is not offered in v1 (GAP-MOD17-01, TRX-089).',
  },
  7: {
    proof: [
      `${ND} › rules 2 and 7: a block proposed by network.respond links the detection at once; approved by a holder of security.ip_lists it writes the rule; the responder cannot approve`,
      `${SD} › credential stuffing: a network at the threshold fires once per window, counts only; below it does not; a rerun adds nothing (rule 7)`,
    ],
  },
  8: {
    proof: [
      `${SD} › rule 8: a rule whose threshold is null (as seeded) or not of its shape is not evaluated; the value is never logged`,
      `${CSD} › rule 8: null is off and always accepted; a value of the shape is read; anything else is refused and read as off`,
    ],
  },
  9: {
    proof: [
      `${NR} › rule 9: an admin-scope rule that leaves no live super-admin session able to reach the console is 422 self_lockout unless confirmed; confirmed, it still needs approval`,
      `${NR} › rule 9 again at approval: an admin allow-list asked while the super admin was inside it is refused when approved once they are outside`,
    ],
  },
  10: {
    proof: [
      `${NT} › rule 10: samples are newest first, paged by cursor, filtered by prefix, and carry prefixes only, never a member hash`,
      `${NLU} › rule 10: only what the Live table shows crosses Redis: no request id, ASN, user agent or address`,
      `${OBS} › rule 10: the IP rollup and the sample get the prefix and the route pattern, never the query string or the full address`,
    ],
  },
  11: {
    proof: [
      `${NL} › rule 11 and §4.2: an open stream gets each sampled request as it is taken, filtered on the server, labelled sampled, prefix only`,
    ],
    note: 'The 5 s bound on screen and the "sampled" notice are the console’s (MOD-17-ADM-01).',
  },
  12: {
    proof: [
      `${NI} › rule 12: a data_breach shows the 72 h clock; overdue without notice; notice stops it; the notice text is not audited`,
      `${NIU} › rule 12: the clock is only for a data_breach, 72 h from aware_at, stopped by the notice`,
    ],
  },
  13: {
    proof: [
      `${NI} › rule 13: forward only; a jump stamps contained_at and resolved_at; back is 409`,
      `${NI} › rule 13: open → post_mortem stamps contained_at and resolved_at; resolved → post_mortem keeps resolved_at`,
      `${NIU} › rule 13: a status moves forward or stays, never back`,
    ],
  },
  14: {
    proof: [
      `${NI} › rule 14: links stamp incident_id on the source rows once; another incident keeps off them`,
      `${NI} › rule 14: the same link twice in one request is stored once, on create and on update`,
      `${NI} › rule 14: adding a link the incident already holds keeps one entry`,
      `${NI} › rule 14: a link to an unknown row is 404 and opens nothing`,
    ],
  },
  15: {
    proof: [
      `${NIU} › rule 15: one open set, and MOD-01's early-unlock check reads the same one`,
      `${AMU} › unlock: at once without an open incident, through approval with one (rule 44)`,
    ],
  },
  16: {
    proof: [
      `${WS} › rule 16: a sync changes only IP Access Rules it tagged; an untagged rule is never deleted`,
      `${WE} › rule 16: the IP access port has no method that changes anything but IP Access Rules`,
      `${NW} › rule 16: reading the WAF page makes no change at Cloudflare`,
    ],
  },
  17: {
    proof: [
      `${RLA} › rule 17: in production a new rate limit and a change to one are refused without an approval; elsewhere both go through`,
    ],
  },
  18: {
    proof: [
      `${NW} › rule 18: Cloudflare unreachable: 200 with the last known status and its time`,
      `${NW} › rule 18: drift entries are listed as a warning whether or not Cloudflare answers; API-only rules are not drift`,
      `${NW} › rule 18: nothing known yet is unknown, not an error`,
    ],
  },
};

/** What waits, and on which task: the gate is claimed when this is empty. */
const PENDING: Record<number, string> = {};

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

/** Whether a title names `rule`: "rule 9", "rules 2 and 13", "rules 1–3", "rules 9, 10, 13". */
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

describe("MOD-17's API gate: rules 1–18", () => {
  test('every rule has exactly one row', () => {
    expect(Object.keys(GATE_RULES).map(Number)).toEqual(
      Array.from({ length: 18 }, (_, i) => i + 1),
    );
  });

  test('every rule has proofs, unless it waits whole; only the parts named in PENDING wait, each on its task', () => {
    expect(
      Object.entries(GATE_RULES)
        .filter(([, row]) => row.proof.length === 0 && !row.whole)
        .map(([rule]) => Number(rule)),
    ).toEqual([]);
    // A rule that waits whole has no proof yet and a pending task.
    for (const [rule, row] of Object.entries(GATE_RULES)) {
      if (row.whole)
        expect([rule, row.proof.length, row.pending !== undefined]).toEqual([rule, 0, true]);
    }
    const waiting = Object.fromEntries(
      Object.entries(GATE_RULES)
        .filter(([, row]) => row.pending !== undefined)
        .map(([rule, row]) => [rule, row.pending!.slice(0, 'MOD-17-WRK-01'.length)]),
    );
    expect(waiting).toEqual(Object.fromEntries(Object.entries(PENDING)));
  });

  test('each proof is a plain, non-skipped test in the named file, and a proof names its rule', async () => {
    const problems: string[] = [];
    for (const [rule, row] of Object.entries(GATE_RULES)) {
      for (const proof of row.proof) {
        const [path, title] = proof.split(' › ');
        if (!path || !title || !(await testTitles(path)).has(title)) {
          problems.push(`rule ${rule}: ${proof}`);
        }
      }
      if (row.whole) continue;
      // §8: "rules 1–18 covered": one proof per rule names it.
      if (!row.proof.some((proof) => namesRule(proof.split(' › ')[1] ?? '', Number(rule)))) {
        problems.push(`rule ${rule}: no proof's title names it`);
      }
    }
    expect(problems).toEqual([]);
  });
});
