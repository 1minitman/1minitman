import { OTHER_ADMIN_ID, permitted, problem, type FakeConsole } from './console-api';
import { remoteRequest } from './config';

// Made-up A31h vendors, A31i webhook health and A31j jobs for the fake API (MOD-02-ADM-02b), in
// the shapes `/admin/v1/config/vendors`, `/admin/v1/config/webhooks/health` and `/admin/v1/jobs`
// serve. Settings, versions, counts and reasons are invented for the tests.

const at = '2026-11-18T15:00:00.000Z';
const minutes = (from: number) => new Date(Date.now() + from * 60_000).toISOString();
const page = <T>(items: T[], next: string | null = null, prev: string | null = null) => ({
  items,
  next_cursor: next,
  prev_cursor: prev,
  has_more: next !== null,
});

// ---- Vendors ---------------------------------------------------------------------------------

export const VENDOR_REQUEST_ID = '00000000-0000-4000-8000-00000000e0a1';
export const VENDOR_ACCEPTED = '00000000-0000-4000-8000-00000000e0a2';

const health = (change: Record<string, unknown> = {}) => ({
  status: 'ok',
  last_checked_at: minutes(-1),
  latency_ms: 1_800,
  checks_24h: 288,
  ok_rate_24h: 0.996,
  ...change,
});
const vendor = (name: string, change: Record<string, unknown> = {}) => ({
  vendor: name,
  settings: {},
  secret_version: 'v1',
  secret_last4: 'ab12',
  last_rotated_at: at,
  rotation_due_at: null,
  webhook_url: null,
  approval_id: null,
  updated_by: null,
  updated_at: at,
  health: health(),
  ...change,
});

/** Termii healthy (or failing), Twilio as backup, PostHog with no secret, carrier not connected. */
export const vendors = (options: { termiiFailing?: boolean } = {}) => [
  vendor('termii', {
    settings: { sender_id: 'TestCo', failover_after: 2 },
    secret_version: 'v3',
    secret_last4: '7f2a',
    health: options.termiiFailing
      ? health({ status: 'failing', ok_rate_24h: 0.38, latency_ms: null })
      : health(),
  }),
  vendor('twilio', {
    secret_version: 'v2',
    secret_last4: 'c91e',
    health: health({ latency_ms: 2_400 }),
  }),
  vendor('posthog', {
    secret_version: null,
    secret_last4: null,
    last_rotated_at: null,
    health: health({ status: 'not_monitored', ok_rate_24h: null, latency_ms: null }),
  }),
  vendor('carrier', {
    secret_version: null,
    secret_last4: null,
    last_rotated_at: null,
    health: health({ status: 'not_monitored', ok_rate_24h: null, latency_ms: null }),
  }),
];

export const vendorRequest = (change: Record<string, unknown> = {}) => ({
  ...remoteRequest(),
  id: VENDOR_REQUEST_ID,
  permission_key: 'config.vendors',
  action: 'config.vendor.rotate',
  target_type: 'vendor_settings',
  target_id: 'twilio',
  payload: { before: {}, after: {} },
  reason: 'Quarterly rotation.',
  requested_by: OTHER_ADMIN_ID,
  ...change,
});

export const answerVendors = (
  console: FakeConsole,
  options: { termiiFailing?: boolean; requests?: unknown[] } = {},
) => {
  console.answer('GET /admin/v1/config/vendors', (_body, state) => {
    const refused = permitted(state, 'config.vendors');
    return refused ?? { status: 200, json: page(vendors(options)) };
  });
  console.answer('POST /admin/v1/config/vendors/{vendor}/rotate-secret', (_body, state, path) => {
    const refused = permitted(state, 'config.vendors');
    if (refused) return refused;
    const found = vendors().find((row) => path.includes(`/${row.vendor}/`));
    if (!found) return problem(404, 'not_found');
    return {
      status: 202,
      json: { approval_id: VENDOR_ACCEPTED, status: 'pending', expires_at: minutes(72 * 60) },
    };
  });
  console.answer('GET /admin/v1/approvals', (_body, _state, _path, query) => ({
    status: 200,
    json: page(
      query.get('target_type') === 'vendor_settings' ? (options.requests ?? [vendorRequest()]) : [],
    ),
  }));
};

// ---- Webhooks --------------------------------------------------------------------------------

const provider = (name: string, change: Record<string, unknown> = {}) => ({
  provider: name,
  received: 0,
  processed: 0,
  failed: 0,
  oldest_unprocessed_at: null,
  last_signature_failure_at: null,
  ...change,
});

/** Termii busiest with 2 failed; RevenueCat with a backlog (or not); Resend with a bad signature. */
export const webhookHealth = (options: { backlog?: boolean } = {}) => ({
  window_hours: 24,
  providers: [
    provider('flutterwave', { received: 1_842, processed: 1_841, failed: 1 }),
    provider('revenuecat', {
      received: 2_311,
      processed: options.backlog ? 2_274 : 2_311,
      oldest_unprocessed_at: options.backlog ? minutes(-14) : null,
    }),
    provider('termii', { received: 6_120, processed: 6_118, failed: 2 }),
    provider('resend', {
      received: 1_906,
      processed: 1_905,
      failed: 1,
      last_signature_failure_at: minutes(-60),
    }),
  ],
});

export const answerWebhooks = (console: FakeConsole, options: { backlog?: boolean } = {}) => {
  console.answer('GET /admin/v1/config/webhooks/health', (_body, state) => {
    const refused = permitted(state, 'network.read');
    return refused ?? { status: 200, json: webhookHealth(options) };
  });
};

// ---- Jobs ------------------------------------------------------------------------------------

export const FAILED_RUN_ID = '00000000-0000-4000-8000-00000000f0b1';
export const RUN_REQUEST_ID = '00000000-0000-4000-8000-00000000f0b2';

const run = (change: Record<string, unknown> = {}) => ({
  id: '00000000-0000-4000-8000-00000000f0b0',
  state: 'completed',
  created_on: minutes(-14),
  started_on: minutes(-14),
  completed_on: minutes(-13),
  duration_ms: 38_000,
  retry_count: 0,
  error: null,
  ...change,
});
const counts = (change: Record<string, number> = {}) => ({
  created: 0,
  retry: 0,
  active: 0,
  completed: 96,
  cancelled: 0,
  failed: 0,
  ...change,
});
const job = (name: string, change: Record<string, unknown> = {}) => ({
  name,
  schedule: 'Every 15 minutes',
  cron: '*/15 * * * *',
  description: `Test job ${name}.`,
  module: 'MOD-02',
  run_now_allowed: true,
  is_destructive: false,
  is_active: true,
  runs_available: true,
  last_run: run(),
  counts_24h: counts(),
  pending_request: null,
  ...change,
});

/** A safe job, a failing one, a destructive one and one waiting for its run request. */
export const jobs = () => [
  job('stats.refresh', { description: 'Refreshes the dashboard numbers.' }),
  job('billing.sync', {
    last_run: run({
      id: FAILED_RUN_ID,
      state: 'failed',
      duration_ms: 30_000,
      error: 'timed out talking to the store',
    }),
    counts_24h: counts({ failed: 3 }),
  }),
  job('erasure.run', {
    schedule: 'Daily 02:00',
    run_now_allowed: false,
    is_destructive: true,
    duration_ms: null,
  }),
  job('vendor.health', {
    schedule: 'Every 5 minutes',
    pending_request: {
      id: '00000000-0000-4000-8000-00000000f0b3',
      job_name: 'vendor.health',
      kind: 'run',
      source_job_id: null,
      status: 'pending',
      requested_by: OTHER_ADMIN_ID,
      created_at: minutes(-1),
      handled_at: null,
      sent_job_id: null,
      detail: null,
    },
  }),
];

const runRequest = (name: string, kind: 'run' | 'retry') => ({
  id: RUN_REQUEST_ID,
  job_name: name,
  kind,
  source_job_id: kind === 'retry' ? FAILED_RUN_ID : null,
  status: 'pending',
  requested_by: OTHER_ADMIN_ID,
  created_at: minutes(0),
  handled_at: null,
  sent_job_id: null,
  detail: null,
});

export const answerJobs = (console: FakeConsole) => {
  console.answer('GET /admin/v1/jobs', (_body, state) => {
    const refused = permitted(state, 'jobs.read');
    return refused ?? { status: 200, json: page(jobs()) };
  });
  console.answer('POST /admin/v1/jobs/{name}/run', (_body, state, path) => {
    const refused = permitted(state, 'jobs.run');
    if (refused) return refused;
    const found = jobs().find((row) => path.endsWith(`/${row.name}/run`));
    if (!found) return problem(404, 'not_found');
    if (found.pending_request) return problem(409, 'duplicate');
    return { status: 202, json: runRequest(found.name, 'run') };
  });
  console.answer('POST /admin/v1/jobs/runs/{id}/retry', (_body, state, path) => {
    const refused = permitted(state, 'jobs.run');
    if (refused) return refused;
    if (!path.includes(FAILED_RUN_ID)) return problem(409, 'illegal_state');
    return { status: 202, json: runRequest('billing.sync', 'retry') };
  });
};
