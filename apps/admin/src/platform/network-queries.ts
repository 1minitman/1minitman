import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import type { SentRequest } from '../access/rbac-ui';
import { useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { COUNTRY_KEY_PREFIX, type CityStatus, type MarketAccepted } from '../lib/markets';
import { call } from '../lib/problem';
import type { RateLimitPatch } from '../lib/rate-limits';
import { collectPages } from '../lib/rbac';
import { createKeyedActions } from './config-queries';

// The A31f rate limits and A31g markets reads and writes (MOD-02-ADM-02a). Every change is a
// request a second admin approves (202), sent with the row's `ETag` as `If-Match` and behind
// "Confirm it's you". Requests waiting are read from the approvals list (GAP-MOD02-48 rule).

/** Where the API files rate-limit and city changes in approvals (`platform-executors.ts`). */
export const RATE_LIMIT_TARGET = 'rate_limit_policies';
export const CITY_TARGET = 'cities';

/** Requests still waiting for one target type: all with `approvals.read`, else the admin's own. */
export const usePendingRequests = (targetType: string, enabled = true) => {
  const { holds, me } = useHolds();
  const tab = holds('approvals.read') ? 'all' : 'mine';
  const query = useQuery({
    queryKey: ['platform-requests', targetType, tab],
    queryFn: () =>
      collectPages((cursor) =>
        call(
          api.GET('/admin/v1/approvals', {
            params: {
              query: { tab, target_type: targetType, status: 'pending', limit: 100, cursor },
            },
          }),
        ),
      ),
    enabled: enabled && me !== undefined,
    retry: false,
  });
  const requests = query.data ?? [];
  return {
    requests,
    onlyMine: tab === 'mine',
    pendingFor: (id: string) => requests.filter((request) => request.target_id === id),
  };
};

// ---- Rate limits -----------------------------------------------------------------------------

/** Every policy (15 today), A to Z by key. */
export const rateLimitsQuery = queryOptions({
  queryKey: ['rate-limits', 'list'],
  queryFn: () =>
    collectPages((cursor) =>
      call(
        api.GET('/admin/v1/security/rate-limits', {
          params: { query: { limit: 100, ...(cursor ? { cursor } : {}) } },
        }),
      ),
    ),
  retry: false,
});

/** A policy and its `ETag`, which a change sends back as `If-Match`. */
const readRateLimit = async (key: string) => {
  const pending = api.GET('/admin/v1/security/rate-limits/{key}', { params: { path: { key } } });
  const row = await call(pending);
  const { response } = await pending;
  return { row, etag: response.headers.get('etag') ?? '' };
};

export const rateLimitQuery = (key: string) =>
  queryOptions({
    queryKey: ['rate-limits', 'one', key],
    queryFn: () => readRateLimit(key),
    retry: false,
  });

export const useRateLimitRequests = () => usePendingRequests(RATE_LIMIT_TARGET);

export interface RateLimitWrite {
  key: string;
  etag: string;
  body: RateLimitPatch;
}

export const useRateLimitWrite = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [keyFor] = useState(() => createKeyedActions());
  return useMutation({
    mutationFn: (write: RateLimitWrite): Promise<SentRequest> =>
      stepUp.run(
        () =>
          keyFor(write.key).run(write, (header) =>
            call(
              api.PATCH('/admin/v1/security/rate-limits/{key}', {
                params: {
                  path: { key: write.key },
                  // A change made since the policy was read is refused (412), not overwritten.
                  header: { ...header, 'if-match': write.etag },
                },
                body: write.body,
              }),
            ),
          ),
        t('admin.step_up.action_change_rate_limit'),
      ),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['rate-limits'] }),
        queryClient.invalidateQueries({ queryKey: ['platform-requests', RATE_LIMIT_TARGET] }),
      ]),
  });
};

// ---- Markets ---------------------------------------------------------------------------------

/** Every country (a few dozen at most), A to Z by ISO code. */
export const countriesQuery = queryOptions({
  queryKey: ['markets', 'countries'],
  queryFn: () =>
    collectPages((cursor) =>
      call(
        api.GET('/admin/v1/config/markets/countries', {
          params: { query: { limit: 100, ...(cursor ? { cursor } : {}) } },
        }),
      ),
    ),
  retry: false,
});

/** One page of cities, at the API's own page size. */
export const citiesQuery = (cursor?: string) =>
  queryOptions({
    queryKey: ['markets', 'cities', cursor ?? ''],
    queryFn: () =>
      call(
        api.GET('/admin/v1/config/markets/cities', {
          params: { query: cursor ? { cursor } : {} },
        }),
      ),
    retry: false,
  });

/** A city and its `ETag`. */
const readCity = async (id: number) => {
  const pending = api.GET('/admin/v1/config/markets/cities/{id}', { params: { path: { id } } });
  const row = await call(pending);
  const { response } = await pending;
  return { row, etag: response.headers.get('etag') ?? '' };
};

export const cityQuery = (id: number) =>
  queryOptions({ queryKey: ['markets', 'city', id], queryFn: () => readCity(id), retry: false });

export const languagesQuery = queryOptions({
  queryKey: ['markets', 'languages'],
  queryFn: () => call(api.GET('/admin/v1/config/markets/languages')),
  retry: false,
});

/**
 * Countries' names: the published English text of every `country.*` key, for an admin who may
 * read translations (GAP-MOD02-67). Without it the page shows ISO codes.
 */
export const useCountryNames = (): ReadonlyMap<string, string> => {
  const { holds } = useHolds();
  const allowed = holds('i18n.manage');
  const query = useQuery({
    queryKey: ['markets', 'country-names'],
    queryFn: () =>
      collectPages((cursor) =>
        call(
          api.GET('/admin/v1/i18n', {
            params: {
              query: {
                key_prefix: COUNTRY_KEY_PREFIX,
                locale: 'en',
                status: 'published',
                limit: 100,
                ...(cursor ? { cursor } : {}),
              },
            },
          }),
        ),
      ),
    enabled: allowed,
    retry: false,
  });
  return new Map((query.data ?? []).map((row) => [row.key, row.value]));
};

export const useCityRequests = () => usePendingRequests(CITY_TARGET);

export interface CityStatusWrite {
  id: number;
  etag: string;
  status: CityStatus;
  reason: string;
}

export const useCityStatusWrite = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [keyFor] = useState(() => createKeyedActions());
  return useMutation({
    mutationFn: (write: CityStatusWrite): Promise<MarketAccepted> =>
      stepUp.run(
        () =>
          keyFor(String(write.id)).run(write, (header) =>
            call(
              api.PATCH('/admin/v1/config/markets/cities/{id}', {
                params: { path: { id: write.id }, header: { ...header, 'if-match': write.etag } },
                body: { market_status: write.status, reason: write.reason },
              }),
            ),
          ),
        t('admin.step_up.action_change_market'),
      ),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['markets'] }),
        queryClient.invalidateQueries({ queryKey: ['platform-requests', CITY_TARGET] }),
      ]),
  });
};
