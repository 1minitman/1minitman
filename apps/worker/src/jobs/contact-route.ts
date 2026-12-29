import type { Database } from '@1minitman/db';
import type postgres from 'postgres';
import {
  HELD_RATE_LIMIT,
  PLACEHOLDER,
  planRouting,
  ROUTABLE_PRIVACY_TOPICS,
  ROUTED_PRIVACY_REQUEST,
  sqlOpeners,
  type Openers,
  type SubmissionRow,
} from '../contact/routing';
import { defineJob } from '../platform/job';
import { adminEventsFromProcess, type AdminEvents } from '../realtime/admin-events';
import { uuidList } from '../web-uploads/storage';

// `contact.route_submissions` (MOD-14-API-followup-submission-routing, P-0640; TRX-424; migration
// 0198; plan rule 17; GAP-MOD14-31; coordinator rulings, 16 Dec 2026): every minute, not
// destructive, may be run now. The public API commits a website submission and answers its
// reference (rule 18); this job routes it (see `../contact/routing.ts` for where each kind goes).
// Unrouted rows are `status = 'new'`, not marked spam, of kind `support` or `safety` (or, from
// P-0764, `data_request` with a topic that names a privacy request kind), with
// `routed_to` empty, the old placeholder mark, or held (a held report gets its case only).
// Oldest first, each in its own transaction, claimed FOR UPDATE SKIP LOCKED: the ticket, its
// messages, the case and the row's `status = 'routed'`, `routed_to` (`support` or `safety_case`) and `ticket_id` commit
// together, so a row is routed once: a failure rolls the row back to `new`, the run goes on with
// the others and then fails, and the runner's retry (or the next minute) routes it. Logs counts
// only: no id, address or message.

/** Submissions listed per query; each is routed in its own transaction. */
export const ROUTE_BATCH = 100;

export interface RouteOutcome {
  tickets: number;
  cases: number;
  /** Privacy requests opened for `data_request` submissions (P-0764). */
  privacyRequests: number;
  /** Rows that failed this run; left `new` for the next. */
  failed: number;
}

export interface RouteOptions {
  openers?: Openers;
  batchSize?: number;
  signal?: AbortSignal;
  /** Tests only: consider these submissions and no others (the suites share a database). */
  onlyIds?: readonly string[];
  /** P-1202: told the channel of each ticket opened, after its transaction commits. */
  onTicket?: (channel: 'web_form' | 'safety') => void;
}

interface Listed {
  id: string;
  created_at: string;
}

/** Whether a row is waiting for this job, on the row aliased `c`. */
const waiting = (tag: postgres.Sql | postgres.TransactionSql) => {
  // Both tags build the same fragment; the union has no common call signature.
  const sql = tag as postgres.Sql;
  return sql`
    c.status = 'new' AND c.spam_marked_at IS NULL
    AND (c.kind IN ('support', 'safety')
         OR (c.kind = 'data_request' AND c.topic = ANY (${[...ROUTABLE_PRIVACY_TOPICS]}::text[])))
    AND (c.routed_to IS NULL OR c.routed_to IN (${PLACEHOLDER}, ${HELD_RATE_LIMIT}))`;
};

/** One submission, in its own transaction: what it opened, or null when it was not waiting. */
export const routeSubmission = (
  database: Database,
  id: string,
  openers: Openers = sqlOpeners,
): Promise<{
  ticket: boolean;
  /** The channel of the ticket opened, when one was. */
  ticketChannel?: 'web_form' | 'safety';
  safetyCase: boolean;
  privacyRequest: boolean;
} | null> =>
  database.sql.begin(async (tx) => {
    const [row] = await tx<SubmissionRow[]>`
      SELECT c.id::text AS id, c.kind::text AS kind, c.email::text AS email, c.topic, c.message,
             c.priority, c.routed_to AS "routedTo", c.ticket_id::text AS "ticketId"
        FROM contact_submissions c
       WHERE c.id = ${id}::uuid AND ${waiting(tx)}
       FOR UPDATE SKIP LOCKED`;
    if (!row) return null;
    const plan = planRouting(row);
    if (!plan) return null;
    // A ticket staff already linked is kept: never a second one.
    const ticketId =
      plan.ticket && row.ticketId === null ? await openers.ticket(tx, row, plan.ticket) : null;
    if (plan.safetyCase) await openers.safetyCase(tx, row);
    if (plan.privacyRequest) await openers.privacyRequest(tx, row, plan.privacyRequest);
    const routedTo = plan.privacyRequest
      ? ROUTED_PRIVACY_REQUEST
      : plan.safetyCase
        ? 'safety_case'
        : 'support';
    await tx`
      UPDATE contact_submissions
         SET status = 'routed', routed_to = ${routedTo},
             ticket_id = COALESCE(${ticketId}::uuid, ticket_id)
       WHERE id = ${row.id}::uuid`;
    return {
      ticket: ticketId !== null,
      ...(ticketId !== null && plan.ticket ? { ticketChannel: plan.ticket } : {}),
      safetyCase: plan.safetyCase,
      privacyRequest: plan.privacyRequest !== undefined,
    };
  });

export const routeSubmissions = async (
  database: Database,
  { openers = sqlOpeners, batchSize = ROUTE_BATCH, signal, onlyIds, onTicket }: RouteOptions = {},
  onError: (submissionId: string, error: unknown) => void = () => undefined,
): Promise<RouteOutcome> => {
  const outcome: RouteOutcome = { tickets: 0, cases: 0, privacyRequests: 0, failed: 0 };
  const scope = uuidList(onlyIds);
  // Keyset over (created_at, id): a row that fails is not listed again in this run.
  let after: Listed | null = null;
  for (;;) {
    if (signal?.aborted) break;
    const listed: Listed[] = await database.sql<Listed[]>`
      SELECT c.id::text AS id, c.created_at::text AS created_at FROM contact_submissions c
       WHERE ${waiting(database.sql)}
         AND (${scope}::uuid[] IS NULL OR c.id = ANY (${scope}::uuid[]))
         AND (${after?.created_at ?? null}::timestamptz IS NULL
              OR (c.created_at, c.id) > (${after?.created_at ?? null}::timestamptz,
                                         ${after?.id ?? null}::uuid))
       ORDER BY c.created_at, c.id
       LIMIT ${batchSize}`;
    if (listed.length === 0) break;
    for (const item of listed) {
      if (signal?.aborted) break;
      after = item;
      try {
        const opened = await routeSubmission(database, item.id, openers);
        if (opened?.ticket) outcome.tickets += 1;
        if (opened?.ticketChannel) onTicket?.(opened.ticketChannel);
        if (opened?.safetyCase) outcome.cases += 1;
        if (opened?.privacyRequest) outcome.privacyRequests += 1;
      } catch (error) {
        outcome.failed += 1;
        onError(item.id, error);
      }
    }
  }
  return outcome;
};

/** An error's class: its name, and the SQLSTATE when PostgreSQL raised it. */
export const errorClass = (error: unknown): string => {
  if (!(error instanceof Error)) return 'unknown';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)
    ? `${error.name} ${code}`
    : error.name;
};

export interface ContactRouteDeps {
  openers?: Openers;
  /** P-1202: the admin stream (from `REDIS_URL`); none sends no event. */
  events?: () => Pick<AdminEvents, 'supportQueueChanged' | 'close'> | null;
  /** Tests only: as `RouteOptions.onlyIds`. */
  onlyIds?: readonly string[];
}

export const createContactRoute = (deps: ContactRouteDeps = {}) =>
  defineJob({
    name: 'contact.route_submissions',
    async handle(_payload, { database, logger, signal }) {
      let firstError: unknown;
      // P-1202 (TRX-976): one support `queue.counts` per channel a ticket opened on, after the run,
      // so the staff inbox refetches; a failed publish is logged and never fails the run.
      const channels = new Set<'web_form' | 'safety'>();
      const outcome = await routeSubmissions(
        database,
        {
          ...(deps.openers ? { openers: deps.openers } : {}),
          ...(signal ? { signal } : {}),
          ...(deps.onlyIds ? { onlyIds: deps.onlyIds } : {}),
          onTicket: (channel) => channels.add(channel),
        },
        (submissionId, error) => {
          firstError ??= error;
          // The submission id and the error's class only (coordinator, 16 Dec 2026): never the
          // message, which can carry a row's values (an address, the report's text).
          logger.error('website submission not routed', {
            submission_id: submissionId,
            error: errorClass(error),
          });
        },
      );
      if (channels.size > 0) {
        const events = (deps.events ?? adminEventsFromProcess)();
        try {
          for (const channel of [...channels].sort()) {
            await events?.supportQueueChanged(channel).catch((error: unknown) => {
              logger.warn('support queue.counts not published', {
                error: error instanceof Error ? error.name : 'error',
              });
            });
          }
        } finally {
          events?.close();
        }
      }
      logger.info('website submissions routed', {
        tickets: outcome.tickets,
        cases: outcome.cases,
        privacy_requests: outcome.privacyRequests,
        failed: outcome.failed,
      });
      // The rows that failed stay `new`; failing the run hands them to the runner's retry.
      if (outcome.failed > 0) {
        throw new Error(`${outcome.failed} website submission(s) not routed`, {
          cause: firstError,
        });
      }
    },
  });

export const contactRoute = createContactRoute();
