import {
  EDGE_TRAFFIC_MAX_ROWS,
  type AdminNetworkEdgeTraffic,
  type AdminNetworkEdgeTrafficQuery,
} from '@1minitman/contracts';
import type { RawEdgeRow } from '../application/ports';

// Cloudflare's groups made safe to show (P-1474, the coordinator's condition): a path becomes one of
// our route templates or `other`, never a raw path or query string, so no member id, token or
// address reaches an admin view; countries and status classes are checked.

/** The key of rows that match nothing, and of those past the row limit. */
export const OTHER = 'other';
/** The country of a row Cloudflare could not place (ISO 3166-1 user-assigned `ZZ`). */
export const UNKNOWN_COUNTRY = 'ZZ';

type Template = { path: string; segments: string[]; params: number };

const isParam = (segment: string) => segment.startsWith(':') || /^\{[^}]+\}$/.test(segment);
const segmentsOf = (path: string) => path.split('/').filter((segment) => segment.length > 0);

/**
 * Maps a raw request path to the route template of ours it matches, else `other`. Templates are
 * our routes' paths (`/v1/members/:id`, `{id}` also read as a parameter); a parameter matches one
 * whole segment. When several match, the one with fewer parameters wins (`/v1/me` over `/v1/:x`).
 */
export const routeTemplateMatcher = (paths: readonly string[]) => {
  const templates: Template[] = [...new Set(paths)]
    .filter((path) => path.startsWith('/') && !path.includes('*'))
    .map((path) => {
      const segments = segmentsOf(path).map((segment) =>
        isParam(segment) ? `:${segment.replace(/^[:{]|}$/g, '')}` : segment,
      );
      return {
        path: segments.length === 0 ? '/' : `/${segments.join('/')}`,
        segments,
        params: segments.filter(isParam).length,
      };
    })
    .sort((a, b) => a.params - b.params || a.path.localeCompare(b.path));
  return (raw: string): string => {
    const path = raw.split(/[?#]/, 1)[0] ?? '';
    if (!path.startsWith('/')) return OTHER;
    const segments = segmentsOf(path);
    const found = templates.find(
      (template) =>
        template.segments.length === segments.length &&
        template.segments.every((segment, i) =>
          isParam(segment) ? (segments[i] ?? '') !== '' : segment === segments[i],
        ),
    );
    return found ? found.path : OTHER;
  };
};

/** A row's key for `groupBy`, or `other` when the value is not one the page can show. */
const keyOf = (
  groupBy: AdminNetworkEdgeTrafficQuery['group_by'],
  value: string,
  template: (raw: string) => string,
): string => {
  if (groupBy === 'path') return template(value);
  if (groupBy === 'country') {
    const code = value.trim().toUpperCase();
    // Cloudflare's own `XX` (unknown) and `T1` (Tor) are not countries.
    return /^[A-Z]{2}$/.test(code) && code !== 'XX' ? code : UNKNOWN_COUNTRY;
  }
  const status = Number(value);
  const statusClass = Number.isInteger(status) ? Math.floor(status / 100) : NaN;
  return statusClass >= 1 && statusClass <= 5 ? String(statusClass) : OTHER;
};

const count = (n: number) => (Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/** Cloudflare's rows summed by their safe key, most requests first, at most the row limit. */
export const edgeRows = (
  groupBy: AdminNetworkEdgeTrafficQuery['group_by'],
  rows: readonly RawEdgeRow[],
  template: (raw: string) => string,
): AdminNetworkEdgeTraffic['rows'] => {
  const sums = new Map<string, { requests: number; bytes: number }>();
  for (const row of rows) {
    const key = keyOf(groupBy, row.value, template);
    const sum = sums.get(key) ?? { requests: 0, bytes: 0 };
    sum.requests += count(row.requests);
    sum.bytes += count(row.bytes);
    sums.set(key, sum);
  }
  const sorted = [...sums.entries()]
    .map(([key, sum]) => ({ key, ...sum }))
    .sort((a, b) => b.requests - a.requests || a.key.localeCompare(b.key));
  if (sorted.length <= EDGE_TRAFFIC_MAX_ROWS) return sorted;
  // The rest, `other` included, summed into one `other` row in the last place.
  const kept = sorted.filter((row) => row.key !== OTHER).slice(0, EDGE_TRAFFIC_MAX_ROWS - 1);
  const keptKeys = new Set(kept.map((row) => row.key));
  const rest = sorted
    .filter((row) => !keptKeys.has(row.key))
    .reduce(
      (sum, row) => ({ requests: sum.requests + row.requests, bytes: sum.bytes + row.bytes }),
      {
        requests: 0,
        bytes: 0,
      },
    );
  return [...kept, { key: OTHER, ...rest }];
};
