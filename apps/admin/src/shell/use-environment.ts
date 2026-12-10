import type { Environment } from '@1minitman/contracts';
import { useQuery } from '@tanstack/react-query';
import { healthQuery } from '../lib/api';
import { meQuery } from '../lib/session';

/**
 * The environment the console shows (badge, tab title; admin spec A04): what `GET /me` said on a
 * signed-in page, otherwise what `/health` says. `GET /me` is only read from the cache here,
 * never fetched: the route guard fetches it, and a page with no session must not ask for it.
 */
export const useEnvironment = (): Environment | undefined => {
  const me = useQuery({ ...meQuery, enabled: false }).data;
  const health = useQuery(healthQuery).data;
  return me?.environment ?? health?.environment;
};
