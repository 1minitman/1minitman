import { JOB_RUN_PARAMS, WEBHOOK_PROVIDERS } from '@1minitman/contracts';
import type { Database } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import type { AuditContext } from '../../admin-access';
import { decodeCursor } from '../domain/config-admin';
import { durationMs, runError, runRefusal, vendorHealth } from '../domain/platform-admin';
import {
  adminOf,
  audited,
  iso,
  page,
  stop,
  type ListQuery,
  type Page,
  type Result,
  type Row,
} from './admin-sql';

// The platform admin reads and the job requests (MOD-02-API-06; rules 15–17, 23; GAP-MOD02-24 to
// GAP-MOD02-29, TRX-136). Rate limits, markets and vendors are written only by the approval
// executors (`platform-executors.ts`); this file reads them, and files run-now and retry requests
// for the worker (GAP-MOD02-24). The queue (`pgboss.job`) is read, never written.

/** An `ETag` from `updated_at`: whole microseconds, as `packages/db` `versionToken`. */
const ETAG = (column: SQL) => sql`((extract(epoch from ${column}) * 1000000)::bigint)::text`;

const RATE_LIMIT_COLUMNS = sql`key, scope, max_requests, window_seconds, lockout_seconds, algorithm,
  applies_to, is_active, fail_closed, description, approval_id, updated_by, updated_at,
  ${ETAG(sql`updated_at`)} AS etag`;
const COUNTRY_COLUMNS = sql`iso2::text AS iso2, name_key, dial_code, emergency_number,
  emergency_number_verified_by, emergency_number_verified_at, is_launch_market,
  allows_international, default_locale::text AS default_locale, timezone_default,
  default_market_status, approval_id, created_at, updated_at, ${ETAG(sql`updated_at`)} AS etag`;
const CITY_COLUMNS = sql`id, country::text AS country, name, ascii_name, admin_area,
  ST_Y(centroid::geometry) AS latitude, ST_X(centroid::geometry) AS longitude, timezone,
  is_popular, market_status, launch_note_key, display_order, stats, approval_id, created_at,
  updated_at, ${ETAG(sql`updated_at`)} AS etag`;
// Never `secret_ref` (GAP-MOD02-27): the location of a secret says where to look for it.
const VENDOR_COLUMNS = sql`v.vendor, v.settings, v.secret_version, v.secret_last4,
  v.last_rotated_at, v.rotation_due_at, v.webhook_url, v.approval_id, v.updated_by, v.updated_at,
  ${ETAG(sql`v.updated_at`)} AS etag,
  h.checked_at AS h_checked_at, h.ok AS h_ok, h.latency_ms AS h_latency_ms,
  coalesce(d.checks, 0) AS d_checks, coalesce(d.ok, 0) AS d_ok`;
const VENDOR_FROM = sql`vendor_settings v
  LEFT JOIN LATERAL (SELECT checked_at, ok, latency_ms FROM vendor_health_checks c
                      WHERE c.vendor = v.vendor ORDER BY checked_at DESC LIMIT 1) h ON true
  LEFT JOIN LATERAL (SELECT count(*)::int AS checks, (count(*) FILTER (WHERE ok))::int AS ok
                       FROM vendor_health_checks c
                      WHERE c.vendor = v.vendor AND c.checked_at >= now() - interval '24 hours') d
         ON true`;
const REQUEST_COLUMNS = sql`id, job_name, kind, source_job_id, status, requested_by, created_at,
  handled_at, sent_job_id, detail`;
const RUN_COLUMNS = sql`id, name, state::text AS state, created_on, started_on, completed_on,
  retry_count, output`;
/** The window of the webhook counts and the job counts. */
const DAY = sql`interval '24 hours'`;
/** How far back the last signature failure is looked for (TRX-136): the table can be large. */
const SIGNATURE_LOOKBACK = sql`interval '30 days'`;
/** The run states, in the order the Jobs page shows them. */
const RUN_STATES = ['created', 'retry', 'active', 'completed', 'cancelled', 'failed'] as const;

const withoutEtag = ({ etag: _etag, ...row }: Row) => row;
const rateLimitOut = (row: Row) => ({ ...withoutEtag(row), updated_at: iso(row.updated_at) });
const countryOut = (row: Row) => ({
  ...withoutEtag(row),
  emergency_number_verified_at: iso(row.emergency_number_verified_at),
  created_at: iso(row.created_at),
  updated_at: iso(row.updated_at),
});
const cityOut = (row: Row) => ({
  ...withoutEtag(row),
  latitude: Number(row.latitude),
  longitude: Number(row.longitude),
  created_at: iso(row.created_at),
  updated_at: iso(row.updated_at),
});
const vendorOut = (row: Row) => {
  const {
    etag: _etag,
    h_checked_at: checkedAt,
    h_ok: ok,
    h_latency_ms: latency,
    d_checks: checks,
    d_ok: okCount,
    ...vendor
  } = row;
  return {
    ...vendor,
    last_rotated_at: iso(vendor.last_rotated_at),
    rotation_due_at: iso(vendor.rotation_due_at),
    updated_at: iso(vendor.updated_at),
    health: vendorHealth(
      checkedAt
        ? {
            checked_at: checkedAt as Date,
            ok: ok as boolean,
            latency_ms: (latency as number | null) ?? null,
          }
        : null,
      { checks: Number(checks), ok: Number(okCount) },
    ),
  };
};
export const requestOut = (row: Row) => ({
  ...row,
  created_at: iso(row.created_at),
  handled_at: iso(row.handled_at),
});
const runOut = (row: Row) => ({
  id: row.id,
  state: row.state,
  created_on: iso(row.created_on),
  started_on: iso(row.started_on),
  completed_on: iso(row.completed_on),
  duration_ms: durationMs(row.started_on, row.completed_on),
  retry_count: Number(row.retry_count),
  error: runError(row.state as string, row.output),
});

/** The queue cannot be read: no worker has created it yet, or the read grant is missing. */
export class QueueUnavailableError extends Error {
  override readonly name = 'QueueUnavailableError';
}
/** `pgboss.job` missing (42P01), its schema missing (3F000) or not granted (42501). */
const QUEUE_DOWN = new Set(['42P01', '3F000', '42501']);
const pgCode = (error: unknown): string | undefined => {
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
};

export interface Etagged {
  row: Row;
  etag: string;
}

export interface PlatformAdminRepository {
  listRateLimits(query: ListQuery): Promise<Page<Row>>;
  getRateLimit(key: string): Promise<Etagged | null>;
  listCountries(query: ListQuery): Promise<Page<Row>>;
  getCountry(iso2: string): Promise<Etagged | null>;
  listCities(
    query: ListQuery & { country?: string | undefined; market_status?: string | undefined },
  ): Promise<Page<Row>>;
  getCity(id: number): Promise<Etagged | null>;
  listVendors(query: ListQuery): Promise<Page<Row>>;
  getVendor(vendor: string): Promise<Etagged | null>;
  webhookHealth(): Promise<Row[]>;
  listJobs(query: ListQuery): Promise<Page<Row>>;
  /** Null when no catalogue row has the name; throws QueueUnavailableError without the queue. */
  jobRuns(name: string, query: ListQuery): Promise<Page<Row> | null>;
  /** One run of the queue by id, for a retry; throws QueueUnavailableError without the queue. */
  getRun(id: string): Promise<{ id: string; name: string; state: string } | null>;
  /** Files a run-now or retry request for the worker (GAP-MOD02-24), audited `job.run`/`job.retry`. */
  requestRun(
    context: AuditContext,
    input: { name: string; kind: 'run' | 'retry'; sourceJobId: string | null },
  ): Promise<Result<Row>>;
}

export const createPlatformAdminRepository = (database: Database): PlatformAdminRepository => {
  const read = async (query: SQL): Promise<Row[]> =>
    (await database.db.execute(query)) as unknown as Row[];
  const readQueue = async (query: SQL): Promise<Row[]> => {
    try {
      return await read(query);
    } catch (error) {
      if (QUEUE_DOWN.has(pgCode(error) ?? '')) throw new QueueUnavailableError();
      throw error;
    }
  };
  const run = audited(database);
  const one = async (query: SQL, out: (row: Row) => Row): Promise<Etagged | null> => {
    const [row] = await read(query);
    return row ? { row: out(row), etag: row.etag as string } : null;
  };

  return {
    async listRateLimits({ limit, cursor }) {
      const after = cursor ? decodeCursor('rate-limits', 1, cursor) : null;
      const rows = await read(sql`
        SELECT ${RATE_LIMIT_COLUMNS} FROM rate_limit_policies
         ${after ? sql`WHERE key > ${String(after[0])}` : sql``}
         ORDER BY key LIMIT ${limit + 1}`);
      return page('rate-limits', rows, limit, (row) => [row.key as string], rateLimitOut);
    },

    getRateLimit: (key) =>
      one(
        sql`SELECT ${RATE_LIMIT_COLUMNS} FROM rate_limit_policies WHERE key = ${key}`,
        rateLimitOut,
      ),

    async listCountries({ limit, cursor }) {
      const after = cursor ? decodeCursor('countries', 1, cursor) : null;
      const rows = await read(sql`
        SELECT ${COUNTRY_COLUMNS} FROM countries
         ${after ? sql`WHERE iso2 > ${String(after[0])}` : sql``}
         ORDER BY iso2 LIMIT ${limit + 1}`);
      return page('countries', rows, limit, (row) => [row.iso2 as string], countryOut);
    },

    getCountry: (iso2) =>
      one(sql`SELECT ${COUNTRY_COLUMNS} FROM countries WHERE iso2 = ${iso2}`, countryOut),

    async listCities({ limit, cursor, country, market_status: status }) {
      const after = cursor ? decodeCursor('cities', 3, cursor) : null;
      const where = [
        country ? sql`country = ${country}` : null,
        status ? sql`market_status = ${status}` : null,
        after
          ? sql`(country::text, ascii_name, id) > (${String(after[0])}, ${String(after[1])}, ${Number(after[2])})`
          : null,
      ].filter((part): part is SQL => part !== null);
      const rows = await read(sql`
        SELECT ${CITY_COLUMNS} FROM cities
         ${where.length > 0 ? sql`WHERE ${sql.join(where, sql` AND `)}` : sql``}
         ORDER BY country::text, ascii_name, id LIMIT ${limit + 1}`);
      return page(
        'cities',
        rows,
        limit,
        (row) => [row.country as string, row.ascii_name as string, Number(row.id)],
        cityOut,
      );
    },

    getCity: (id) => one(sql`SELECT ${CITY_COLUMNS} FROM cities WHERE id = ${id}`, cityOut),

    async listVendors({ limit, cursor }) {
      const after = cursor ? decodeCursor('vendors', 1, cursor) : null;
      const rows = await read(sql`
        SELECT ${VENDOR_COLUMNS} FROM ${VENDOR_FROM}
         ${after ? sql`WHERE v.vendor > ${String(after[0])}` : sql``}
         ORDER BY v.vendor LIMIT ${limit + 1}`);
      return page('vendors', rows, limit, (row) => [row.vendor as string], vendorOut);
    },

    getVendor: (vendor) =>
      one(sql`SELECT ${VENDOR_COLUMNS} FROM ${VENDOR_FROM} WHERE v.vendor = ${vendor}`, vendorOut),

    async webhookHealth() {
      const [counts, waiting, signatures] = await Promise.all([
        read(sql`
          SELECT provider, count(*)::int AS received,
                 (count(*) FILTER (WHERE status = 'processed'))::int AS processed,
                 (count(*) FILTER (WHERE status = 'failed'))::int AS failed
            FROM webhook_events WHERE received_at >= now() - ${DAY} GROUP BY provider`),
        read(sql`
          SELECT provider, min(received_at) AS at FROM webhook_events
           WHERE status IN ('received', 'processing') GROUP BY provider`),
        read(sql`
          SELECT provider, max(received_at) AS at FROM webhook_events
           WHERE NOT signature_valid AND received_at >= now() - ${SIGNATURE_LOOKBACK}
           GROUP BY provider`),
      ]);
      const by = (rows: Row[]) => new Map(rows.map((row) => [row.provider as string, row]));
      const [count, oldest, signature] = [by(counts), by(waiting), by(signatures)];
      // Every provider the table allows, in that order, with zeros where nothing arrived.
      return WEBHOOK_PROVIDERS.map((provider) => ({
        provider,
        received: Number(count.get(provider)?.received ?? 0),
        processed: Number(count.get(provider)?.processed ?? 0),
        failed: Number(count.get(provider)?.failed ?? 0),
        oldest_unprocessed_at: iso(oldest.get(provider)?.at),
        last_signature_failure_at: iso(signature.get(provider)?.at),
      }));
    },

    async listJobs({ limit, cursor }) {
      const after = cursor ? decodeCursor('jobs', 1, cursor) : null;
      const jobs = await read(sql`
        SELECT name, schedule, cron, description, module, run_now_allowed, is_destructive, is_active
          FROM worker_jobs ${after ? sql`WHERE name > ${String(after[0])}` : sql``}
         ORDER BY name LIMIT ${limit + 1}`);
      const names = jobs.slice(0, limit).map((job) => job.name as string);
      const list = sql`${`{${names.join(',')}}`}::text[]`;
      const pending = names.length
        ? await read(sql`SELECT ${REQUEST_COLUMNS} FROM job_run_requests
                          WHERE status = 'pending' AND job_name = ANY(${list})
                          ORDER BY created_at`)
        : [];
      let lastRuns: Row[] = [];
      let counts: Row[] = [];
      let available = true;
      try {
        if (names.length) {
          [lastRuns, counts] = await Promise.all([
            readQueue(sql`SELECT DISTINCT ON (name) ${RUN_COLUMNS} FROM pgboss.job
                           WHERE name = ANY(${list}) ORDER BY name, created_on DESC, id DESC`),
            readQueue(sql`SELECT name, state::text AS state, count(*)::int AS n FROM pgboss.job
                           WHERE name = ANY(${list}) AND created_on >= now() - ${DAY}
                           GROUP BY name, state`),
          ]);
        }
      } catch (error) {
        if (!(error instanceof QueueUnavailableError)) throw error;
        available = false;
      }
      const last = new Map(lastRuns.map((row) => [row.name as string, row]));
      const waiting = new Map(pending.map((row) => [row.job_name as string, row]));
      return page(
        'jobs',
        jobs,
        limit,
        (row) => [row.name as string],
        (job) => {
          const name = job.name as string;
          const tally = Object.fromEntries(RUN_STATES.map((state) => [state, 0]));
          for (const row of counts)
            if (row.name === name) tally[row.state as string] = Number(row.n);
          const lastRun = last.get(name);
          const request = waiting.get(name);
          return {
            ...job,
            runs_available: available,
            last_run: lastRun ? runOut(lastRun) : null,
            counts_24h: tally,
            pending_request: request ? requestOut(request) : null,
          };
        },
      );
    },

    async jobRuns(name, { limit, cursor }) {
      const [job] = await read(sql`SELECT 1 FROM worker_jobs WHERE name = ${name}`);
      if (!job) return null;
      const after = cursor ? decodeCursor(`runs:${name}`, 2, cursor) : null;
      const rows = await readQueue(sql`
        SELECT ${RUN_COLUMNS} FROM pgboss.job WHERE name = ${name}
         ${after ? sql`AND (created_on, id) < (${String(after[0])}::timestamptz, ${String(after[1])}::uuid)` : sql``}
         ORDER BY created_on DESC, id DESC LIMIT ${limit + 1}`);
      return page(
        `runs:${name}`,
        rows,
        limit,
        (row) => [iso(row.created_on) ?? '', row.id as string],
        runOut,
      );
    },

    async getRun(id) {
      const [row] = await readQueue(
        sql`SELECT id, name, state::text AS state FROM pgboss.job WHERE id = ${id}::uuid`,
      );
      return row
        ? { id: row.id as string, name: row.name as string, state: row.state as string }
        : null;
    },

    requestRun: (context, { name, kind, sourceJobId }) =>
      run(context, async (tx, audit) => {
        const [job] = (await tx.execute(sql`
          SELECT run_now_allowed, is_destructive, is_active FROM worker_jobs
           WHERE name = ${name} FOR SHARE`)) as unknown as {
          run_now_allowed: boolean;
          is_destructive: boolean;
          is_active: boolean;
        }[];
        if (!job) return stop('not_found');
        // A job whose runs carry parameters is filed only by its own route (TRX-181): the Jobs
        // page has none to give, and a retry would repeat another admin's request.
        const filedBy = JOB_RUN_PARAMS[name]?.filedBy;
        if (filedBy && kind === 'run') {
          return stop('validation', {
            cause: 'params_required',
            detail: `This job runs with parameters; ask for it with ${filedBy}.`,
          });
        }
        if (filedBy) {
          return stop('illegal_state', {
            detail: `This job is not retried here; ask for a new run with ${filedBy}.`,
          });
        }
        const refusal = runRefusal(job);
        if (refusal) return stop('illegal_state', { detail: refusal });
        // One pending request per job (run) or per failed run (retry): the partial unique index
        // of 0020 holds it; ON CONFLICT turns a second click into a refusal, not an error.
        const [created] = (await tx.execute(sql`
          INSERT INTO job_run_requests (job_name, kind, source_job_id, requested_by)
          VALUES (${name}, ${kind}, ${sourceJobId}::uuid, ${adminOf(context)}::uuid)
          ON CONFLICT DO NOTHING
          RETURNING ${REQUEST_COLUMNS}`)) as unknown as Row[];
        if (!created) {
          return stop('duplicate', { detail: 'a request for this job is still waiting' });
        }
        await audit({
          action: kind === 'run' ? 'job.run' : 'job.retry',
          targetType: 'job_run_requests',
          targetId: created.id as string,
          before: null,
          after: { job_name: name, kind, source_job_id: sourceJobId, status: 'pending' },
          plain: ['job_name', 'kind', 'source_job_id', 'status'],
        });
        return requestOut(created);
      }),
  };
};
