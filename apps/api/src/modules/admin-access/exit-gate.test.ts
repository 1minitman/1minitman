import { describe, expect, test } from 'bun:test';

/**
 * MOD-01 exit gate, items 1–10 (plan §10; MOD-01-QA-02): each item names the tests that prove
 * it, as `path › title` from the repository root, and what only the owner can do. A title must be
 * a plain `test(` in that file (Bun or Playwright), not skipped, `.todo`, `.if` or `.each`.
 *
 * - `proof`: the tests on develop.
 * - `record`: the progress-log entry that recorded a gate this item rests on.
 * - `pending`: the open pull requests that bring the rest of the item.
 * - `ownerPending`: who does what on staging; an agent never ticks these (coordinator,
 *   10 Dec 2026).
 * - `missing`: no test proves the item yet; named so it is not taken as met.
 * - `limits`: what the proof does not reach, with the §12 gap that decides it.
 * - `gateOpen`: item 10 is computed from §12 below; the gaps still open are pinned in
 *   `OPEN_GAPS`, so the item stays open without turning develop red.
 */
interface Row {
  proof: string[];
  record?: string;
  pending?: string;
  ownerPending?: string;
  missing?: string;
  limits?: { gap: string; note: string };
  gateOpen?: true;
}

const AA = 'apps/api/src/modules/admin-access';
const PIPE = `${AA}/pipeline.test.ts`;
const CONTRACT = `${AA}/audit-contract.test.ts`;
const SIGNIN = `${AA}/sign-in.test.ts`;
const ACCESS = `${AA}/admin-access.test.ts`;
const BREAK = `${AA}/break-glass.test.ts`;
const CHAIN = 'apps/worker/src/jobs/audit-verify-chain.integration.test.ts';
const E2E = 'apps/admin/e2e';

/** The console side of [ADM A02], A03, A05, A06 and A07, one or more journeys per board. */
const CONSOLE = [
  `${E2E}/auth.spec.ts › a signed-out visit goes to sign-in and comes back after both steps`,
  `${E2E}/auth.spec.ts › an invite is set up end to end with a passkey, then signs in with it`,
  `${E2E}/auth.spec.ts › a recovery code signs in, then a new factor and new codes are required`,
  `${E2E}/sessions.spec.ts › lists the live sessions and ends another one, with a key`,
  `${E2E}/sessions.spec.ts › the idle expiry locks the page where it is; "Sign in again" comes back to it`,
  `${E2E}/roles.spec.ts › lists system roles first with counts, and the request waiting on a role`,
  `${E2E}/roles-writes.spec.ts › clones a role as it is: the key comes from the name, and the request is a clone`,
  `${E2E}/approvals.spec.ts › opens on the requests waiting for me, with what, who, why and the time left`,
  `${E2E}/audit.spec.ts › opens on the last 24 hours, newest first, with who, what, on, why and the time`,
];

const EXIT_GATE: Record<number, Row> = {
  // API gate in §8 green.
  1: {
    proof: [
      `${PIPE} › every admin operation: 401 without the cookie, and refused without its permission`,
      `${CONTRACT} › every admin write in the OpenAPI document has a row, and every row a write`,
    ],
    record:
      'P-0166: API gate items 1–5 passed, with the exceptions GAP-MOD01-39, GAP-MOD01-32 and rule 46',
    ownerPending:
      'The owner runs API gate item 6 on staging: invite → password → MFA → session through the API alone, and a sign-in without a second factor is impossible',
  },
  // Acceptance checklists of [ADM A02], A03, A05, A06, A07, A08 ticked on staging.
  2: {
    proof: CONSOLE,
    pending: 'A08 in the console: #218 (MOD-01-ADM-06a) and #220 (MOD-01-ADM-06b)',
    ownerPending:
      'The owner walks the acceptance checklists of [ADM A02], A03, A05, A06, A07 and A08 on staging and ticks them',
  },
  // Milestone gates M1 (A02, A03 parts) and M2 in [ADM §3] reached.
  3: {
    proof: [
      `${E2E}/auth.spec.ts › a signed-out visit goes to sign-in and comes back after both steps`,
      `${E2E}/sessions.spec.ts › lists the live sessions and ends another one, with a key`,
      `${E2E}/roles.spec.ts › lists system roles first with counts, and the request waiting on a role`,
      `${E2E}/approvals.spec.ts › opens on the requests waiting for me, with what, who, why and the time left`,
      `${E2E}/audit.spec.ts › opens on the last 24 hours, newest first, with who, what, on, why and the time`,
    ],
    pending: 'M2 needs A08 in the console: #218 and #220',
    ownerPending: 'The owner confirms milestone gates M1 and M2 of [ADM §3] on staging',
  },
  // [ADM §4] "Security and access".
  4: {
    proof: [
      `${PIPE} › every admin operation: 401 without the cookie, and refused without its permission`,
      `${PIPE} › step 3: a permission held now passes; one not held is 403 permission with the key`,
      `${PIPE} › step 4: a route that is not scoped accepts the permission only in global scope`,
      `${PIPE} › step 6: a requires_reauth permission needs MFA within the window on this session`,
      `${CONTRACT} › every admin write in the OpenAPI document has a row, and every row a write`,
      `${AA}/approvals.test.ts › rule 35: approval executes once, in one transaction, with every audit row`,
      `${SIGNIN} › blocked states after a right password: suspended, invited, no factor (rules 11, 16)`,
      `${SIGNIN} › keep-alive moves the idle expiry, never past the absolute end (rule 18)`,
      `${ACCESS} › idle expiry never passes the 8 h absolute expiry (the CHECK of admin_sessions)`,
      `${ACCESS} › a revoked, idle or expired session is session_expired`,
      `${CHAIN} › a clean chain verifies to its last row and records the last chain_seq`,
      `${CHAIN} › an edited row is found at its chain_seq, opens an incident and raises chain.broken once`,
      `${CHAIN} › a row re-hashed over a forged link is found at that row by the link alone`,
    ],
    ownerPending:
      'The owner confirms a nightly `audit.verify_chain` run verifies the whole staging history',
  },
  // `v_admin_mfa_gaps` is empty on staging.
  5: {
    proof: [],
    ownerPending: 'The owner checks that `v_admin_mfa_gaps` is empty on staging',
  },
  // The staging allow-list is its own list (AD-24) and is verified from an outside network.
  6: {
    proof: [
      `${PIPE} › step 5: no rules pass; a deny rule or an allow-list the caller is outside refuses`,
    ],
    ownerPending:
      "The owner sets staging's own allow-list (AD-24 in [ADM App. D]) and checks it from a network outside it",
  },
  // The break-glass drill has been run once on staging.
  7: {
    proof: [
      `${BREAK} › activation is approved by a second super admin: 4 hours, everyone told`,
      `${BREAK} › the break-glass session closes itself: everything ends, an incident opens`,
      'apps/worker/src/jobs/admin-break-glass-expire.integration.test.ts › an ended grant is closed as the API closes it, by the system',
    ],
    ownerPending:
      'The owner and a second super admin run the break-glass drill once on staging: a 4 h grant, the warning bar, the review incident on close',
  },
  // No response contains a password hash, TOTP secret, recovery code digest or session token.
  8: {
    proof: [
      `${AA}/admin-management.test.ts › the detail has the security state and no secrets; unknown is 404`,
      `${AA}/no-secrets.integration.test.ts › API gate: no /admin/v1 response carries a password hash, TOTP secret, recovery code, session token or invite token (item 8)`,
    ],
    limits: {
      gap: 'GAP-MOD01-54',
      note: 'the writes named in `NO_SUCCESS` of no-secrets.integration.test.ts answer with their problem, not a 2xx: the MOD-02 configuration writes (their answers carry no admin, session, factor or approval data), break-glass close and the export download link',
    },
  },
  // Staging holds test accounts only [OD-10].
  9: {
    proof: [],
    ownerPending: 'The owner confirms that staging holds test accounts only [OD-10]',
  },
  // Every gap in §12 is decided or carried in 1MM-LOG-03.
  10: { proof: [], gateOpen: true },
};

/**
 * The §12 gaps that are still open: not decided, closed, deferred or carried to a named task
 * (rows whose decision is still open or the owner's included).
 * A gap that opens or closes fails the test until this list follows it.
 */
const OPEN_GAPS: Record<string, string> = {
  'GAP-MOD01-32': 'impossible travel, city and ASN on sessions wait on an owner edge setting',
  'GAP-MOD01-34': "device enforcement and device certificates are the owner's (production, guards)",
};

type Status = 'open' | 'decided' | 'closed' | 'resolved' | 'deferred' | 'carried' | 'waits';

/**
 * How a §12 status cell reads, first match wins. `carried`: a named later task, module or test
 * builds it. `waits`: the cell names what waits on the gap and the row's decision is still open
 * or the owner's, so it counts as open. GAP-MOD01-33 (nothing until incident 10,000) is MOD-17's.
 */
const STATUS_FORMS: [RegExp, Status][] = [
  [/^Open\b/, 'open'],
  [/^None \(decided\b/, 'decided'],
  [/^None$/, 'decided'],
  [/^Closed\b/, 'closed'],
  [/^Resolved$/, 'resolved'],
  [/^No$/, 'resolved'],
  [/^Deferred: /, 'deferred'],
  [/^Impossible travel; city and ASN on sessions$/, 'waits'],
  [/^Nothing yet \(incident 10,000\)$/, 'carried'],
  [/^Device enforcement; device certificates$/, 'waits'],
  [/^Audit contract test$/, 'carried'],
  [/^Owner: the module that creates each queue table$/, 'carried'],
  // A task id carries the gap only at the start of the cell (after one of the three lead-ins in
  // use), so a cell that merely mentions a task, its decision still open, is not read as carried.
  [/^(?:Part of |Alert rules in |API side built in )?`?MOD-\d\d-(?:API|ADM|WRK|DB|QA)-/, 'carried'],
];

const ROOT = new URL('../../../../../', import.meta.url);
const PLAN = 'docs/execution/1MM-EXE-MOD-01-ADMIN-ACCESS-AND-GOVERNANCE.md';

/** Each §12 row's gap id and status cell (the last column), split on unescaped pipes. */
const gapStatuses = async (): Promise<[string, string][]> => {
  const text = await Bun.file(new URL(PLAN, ROOT).pathname).text();
  const section = text.slice(text.indexOf('## 12. Gaps raised'), text.indexOf('## Change log'));
  return section
    .split('\n')
    .filter((line) => line.startsWith('| GAP-MOD01-'))
    .map((line) => {
      const cells = line
        .slice(1, -1)
        .split(/(?<!\\)\|/)
        .map((cell) => cell.trim());
      return [cells[0]!, cells.at(-1)!];
    });
};

const classify = (status: string): Status | undefined =>
  STATUS_FORMS.find(([form]) => form.test(status))?.[1];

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

const itemsWhere = (keep: (row: Row) => boolean) =>
  Object.entries(EXIT_GATE)
    .filter(([, row]) => keep(row))
    .map(([item]) => Number(item));

describe("MOD-01's exit gate: items 1–10", () => {
  test('every item has exactly one row', () => {
    expect(Object.keys(EXIT_GATE).map(Number)).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
  });

  test('each item is proved, waits on the owner, or is computed', () => {
    expect(
      itemsWhere((row) => row.proof.length === 0 && !row.ownerPending && !row.gateOpen),
    ).toEqual([]);
  });

  test('the items still open are exactly those agreed', () => {
    expect(itemsWhere((row) => row.ownerPending !== undefined)).toEqual([1, 2, 3, 4, 5, 6, 7, 9]);
    expect(itemsWhere((row) => row.pending !== undefined)).toEqual([2, 3]);
    expect(itemsWhere((row) => row.missing !== undefined)).toEqual([]);
    expect(itemsWhere((row) => row.limits !== undefined)).toEqual([8]);
    expect(itemsWhere((row) => row.gateOpen === true)).toEqual([10]);
  });

  test('each proof is a plain, non-skipped test in the named file', async () => {
    const problems: string[] = [];
    for (const [item, row] of Object.entries(EXIT_GATE)) {
      for (const proof of row.proof) {
        const [path, title] = proof.split(' › ');
        if (!path || !title || !(await testTitles(path)).has(title)) {
          problems.push(`item ${item}: ${proof}`);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  test('item 10: every §12 status reads as one known form', async () => {
    const statuses = await gapStatuses();
    expect(statuses.length).toBeGreaterThan(0);
    expect(statuses.filter(([, status]) => !classify(status))).toEqual([]);
  });

  test('item 10: a cell that only mentions a task id is not carried', () => {
    expect(classify('Owner decides; MOD-01-API-12 waits')).toBeUndefined();
    expect(classify('Part of MOD-01-API-04')).toBe('carried');
    expect(classify('`MOD-01-ADM-06b`')).toBe('carried');
  });

  test('item 8: what the scan does not reach is a decided §12 gap', async () => {
    const statuses = new Map(await gapStatuses());
    for (const [item, row] of Object.entries(EXIT_GATE)) {
      if (!row.limits) continue;
      const status = statuses.get(row.limits.gap);
      expect(`item ${item}: ${row.limits.gap} ${classify(status ?? '') ?? status}`).toBe(
        `item ${item}: ${row.limits.gap} decided`,
      );
    }
  });

  test('item 10: the open §12 gaps are exactly OPEN_GAPS', async () => {
    const open = (await gapStatuses())
      .filter(([, status]) => ['open', 'waits'].includes(classify(status) ?? ''))
      .map(([gap]) => gap);
    expect(open).toEqual(Object.keys(OPEN_GAPS));
  });
});
