import type { EdgeTrafficAnswer, EdgeTrafficReader } from '../application/ports';
import { EdgeTrafficUnavailableError } from '../application/ports';

// PLACEHOLDER (GAP-MOD17-02, P-1474): the edge traffic reader until MOD-17-OPS-01 brings the owner's
// Cloudflare token. As the WAF placeholder does (placeholder-waf.ts): in production it answers as
// Cloudflare not configured, so the route answers 503; elsewhere a fixed sample, marked
// `sample: true` so nobody takes it for real traffic. Its paths are raw on purpose, ids and a
// query string among them: the read maps them to route templates or `other`.

export const PLACEHOLDER_EDGE_SAMPLE: Record<
  'country' | 'status_class' | 'path',
  EdgeTrafficAnswer['rows']
> = {
  country: [
    { value: 'NG', requests: 1200, bytes: 4_800_000 },
    { value: 'GB', requests: 140, bytes: 560_000 },
    { value: 'XX', requests: 3, bytes: 900 },
  ],
  status_class: [
    { value: '200', requests: 1250, bytes: 5_000_000 },
    { value: '404', requests: 60, bytes: 30_000 },
    { value: '503', requests: 2, bytes: 400 },
  ],
  path: [
    { value: '/v1/me', requests: 700, bytes: 1_400_000 },
    { value: '/health', requests: 400, bytes: 40_000 },
    { value: '/wp-login.php?redirect=/', requests: 30, bytes: 9_000 },
  ],
};

export const placeholderEdgeTrafficReader = (appEnv: string): EdgeTrafficReader => ({
  async edgeTraffic(request) {
    if (appEnv === 'production') throw new EdgeTrafficUnavailableError('not_configured');
    return { sample: true, rows: structuredClone(PLACEHOLDER_EDGE_SAMPLE[request.groupBy]) };
  },
});

/** The reader for this process: the placeholder until the real adapter lands (MOD-17-OPS-01). */
export const edgeTrafficReaderFromProcess = (appEnv: string): EdgeTrafficReader =>
  placeholderEdgeTrafficReader(appEnv);
