import { exportItem, type ExportFixture } from './audit';
import { permitted, problem, type FakeConsole } from './console-api';

// A23's reads and exports and A22's flag-off list (P-0889) on the fake API. Revenue rows are
// made-up daily totals for 1 to 10 Dec 2026 (the page reads that range) and for 21 to 30 Nov
// 2026 (the period before), production only unless sandbox is asked for: Gold and Premium on
// Flutterwave and the App Store, Black Badge on Google Play, members in NG, GH and unknown.
// Exports: the revenue export queues an A23 export at once; the ledger export answers 202 with
// an approval; my exports filter by module. Made-up data.

export const RANGE = { from: '2026-12-01', to: '2026-12-10' };
export const DOWNLOAD = '/downloads/revenue_2026-12-01_2026-12-10.csv';

type Row = {
  day: string;
  provider: string;
  product: string;
  country: string;
  paid_count: number;
  gross_usd_cents: number;
  refunds_usd_cents: number;
  sandbox?: boolean;
};

export const revenueRows: Row[] = [
  // The range: gross 975 + 975 + 250 + 250 + 100 = 2,550; refunds 975.
  {
    day: '2026-12-01',
    provider: 'flutterwave',
    product: 'gold_monthly',
    country: 'NG',
    paid_count: 1,
    gross_usd_cents: 975,
    refunds_usd_cents: 0,
  },
  {
    day: '2026-12-03',
    provider: 'flutterwave',
    product: 'gold_monthly',
    country: 'NG',
    paid_count: 1,
    gross_usd_cents: 975,
    refunds_usd_cents: 975,
  },
  {
    day: '2026-12-03',
    provider: 'app_store',
    product: 'premium_monthly',
    country: 'GH',
    paid_count: 1,
    gross_usd_cents: 250,
    refunds_usd_cents: 0,
  },
  {
    day: '2026-12-08',
    provider: 'app_store',
    product: 'premium_monthly',
    country: 'GH',
    paid_count: 1,
    gross_usd_cents: 250,
    refunds_usd_cents: 0,
  },
  {
    day: '2026-12-09',
    provider: 'google_play',
    product: 'black_badge',
    country: 'ZZ',
    paid_count: 1,
    gross_usd_cents: 100,
    refunds_usd_cents: 0,
  },
  // A sandbox payment, only when asked for.
  {
    day: '2026-12-05',
    provider: 'google_play',
    product: 'gold_monthly',
    country: 'NG',
    paid_count: 1,
    gross_usd_cents: 975,
    refunds_usd_cents: 0,
    sandbox: true,
  },
  // The period before: gross 2,000, refunds 0.
  {
    day: '2026-11-25',
    provider: 'flutterwave',
    product: 'gold_monthly',
    country: 'NG',
    paid_count: 2,
    gross_usd_cents: 1950,
    refunds_usd_cents: 0,
  },
  {
    day: '2026-11-28',
    provider: 'google_play',
    product: 'black_badge',
    country: 'GH',
    paid_count: 1,
    gross_usd_cents: 50,
    refunds_usd_cents: 0,
  },
];

export const OFFER = {
  id: '0191a2b3-c4d5-7e6f-8a9b-870000000001',
  slug: 'launch-week',
  type: 'trial_extension',
  status: 'draft',
  starts_at: '2027-02-01T09:00:00.000Z',
  ends_at: '2027-02-08T09:00:00.000Z',
};

export const answerRevenueReports = (
  console: FakeConsole,
  {
    payouts = [],
    offers = { enabled: false, items: [OFFER] },
    exports = [],
  }: {
    payouts?: unknown[];
    offers?: { enabled: boolean; items: unknown[] };
    exports?: ExportFixture[];
  } = {},
) => {
  console.answer('GET /admin/v1/reports/revenue', (_body, state, _path, query) => {
    const refused = permitted({ ...state, recentlyVerified: true }, 'analytics.read');
    if (refused) return refused;
    const from = query.get('from') ?? '';
    const to = query.get('to') ?? '';
    const sandbox = query.get('include_sandbox') === 'true';
    const rows = revenueRows
      .filter((row) => row.day >= from && row.day <= to && (sandbox || !row.sandbox))
      .map(({ sandbox: _sandbox, ...row }) => row);
    return { status: 200, json: { rows, include_sandbox: sandbox } };
  });
  console.answer('GET /admin/v1/billing/payouts', () => ({
    status: 200,
    json: { items: payouts, next_cursor: null, prev_cursor: null, has_more: false },
  }));
  console.answer('GET /admin/v1/offers', () => ({ status: 200, json: offers }));

  const items = exports;
  console.answer('POST /admin/v1/reports/revenue/exports', (body, state) => {
    const refused = permitted(state, 'analytics.export');
    if (refused) return refused;
    const request = body as { from: string; to: string; include_sandbox: boolean };
    const made = exportItem({
      id: '00000000-0000-4000-8000-0000000e7a23',
      module: 'A23',
      kind: 'revenue_daily',
      status: 'queued',
      filters: { from: request.from, to: request.to, include_sandbox: request.include_sandbox },
      created_at: new Date().toISOString(),
      expires_at: null,
      row_count: null,
      bytes: null,
    });
    items.unshift(made);
    return { status: 202, json: made };
  });
  console.answer('POST /admin/v1/billing/exports', (_body, state) => {
    const refused = permitted(state, 'billing.export');
    if (refused) return refused;
    return {
      status: 202,
      json: {
        approval_id: '0191a2b3-c4d5-7e6f-8a9b-880000000001',
        status: 'pending',
        expires_at: new Date(Date.now() + 48 * 3_600_000).toISOString(),
      },
    };
  });
  console.answer('GET /admin/v1/exports', (_body, _state, _path, query) => {
    const module = query.get('module');
    for (const item of items) {
      if (item.status === 'queued') {
        Object.assign(item, {
          status: 'ready',
          row_count: '10',
          bytes: '2048',
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        });
      }
    }
    return {
      status: 200,
      json: {
        items: items
          .filter((item) => !module || item.module === module)
          .map((item) => ({ ...item })),
        next_cursor: null,
        prev_cursor: null,
        has_more: false,
      },
    };
  });
  console.answer('POST /admin/v1/exports/{id}/download-link', (_body, _state, path) => {
    const item = items.find((entry) => path.includes(entry.id));
    if (!item) return problem(404, 'not_found');
    return { status: 200, json: { url: DOWNLOAD, expires_at: item.expires_at } };
  });
  return { items };
};
