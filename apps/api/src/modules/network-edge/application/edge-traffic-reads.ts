import type { AdminNetworkEdgeTraffic, AdminNetworkEdgeTrafficQuery } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import { edgeRows, routeTemplateMatcher } from '../domain/edge-traffic';
import { EdgeTrafficUnavailableError, type EdgeTrafficReader } from './ports';

// GET /admin/v1/network/edge-traffic (GAP-MOD17-02, P-1474; TRX-089). Cloudflare is asked on each
// read, with a 3 s bound, and nothing is kept (no history). When it cannot be read the answer is a
// 503 and the kind is logged; nothing here writes at Cloudflare (rule 16).

/** How long Cloudflare may take to answer. */
export const EDGE_READ_TIMEOUT_MS = 3_000;

export interface EdgeTrafficReads {
  read(query: AdminNetworkEdgeTrafficQuery): Promise<AdminNetworkEdgeTraffic>;
}

export interface EdgeTrafficReadsDeps {
  reader: EdgeTrafficReader;
  /** Our routes' paths, the templates a path is mapped to (read once, on the first read). */
  routePaths: () => readonly string[];
  logger?: Pick<Logger, 'warn'>;
  /** Tests only. */
  now?: () => Date;
  timeoutMs?: number;
}

const errorKind = (error: unknown) =>
  error instanceof EdgeTrafficUnavailableError
    ? error.kind
    : error instanceof Error
      ? error.name
      : 'unknown';

export const createEdgeTrafficReads = (deps: EdgeTrafficReadsDeps): EdgeTrafficReads => {
  const now = deps.now ?? (() => new Date());
  const timeoutMs = deps.timeoutMs ?? EDGE_READ_TIMEOUT_MS;
  let matcher: ((raw: string) => string) | undefined;
  const template = (raw: string) => (matcher ??= routeTemplateMatcher(deps.routePaths()))(raw);

  return {
    async read(query) {
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const answer = await Promise.race([
          deps.reader.edgeTraffic(
            { from: new Date(query.from), to: new Date(query.to), groupBy: query.group_by },
            controller.signal,
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new EdgeTrafficUnavailableError('timeout'));
            }, timeoutMs);
          }),
        ]);
        return {
          fetched_at: now().toISOString(),
          group_by: query.group_by,
          sample: answer.sample,
          rows: edgeRows(query.group_by, answer.rows, template),
        };
      } catch (error) {
        deps.logger?.warn('edge traffic unavailable', { error: errorKind(error) });
        // Not configured (no token yet) is a state, not a fault (P-1088): logged at info, no Sentry.
        const notConfigured =
          error instanceof EdgeTrafficUnavailableError && error.kind === 'not_configured';
        throw new ProblemError('dependency_unavailable', {}, { expected: notConfigured });
      } finally {
        clearTimeout(timer);
      }
    },
  };
};
