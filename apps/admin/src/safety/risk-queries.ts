import { queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import { call } from '../lib/problem';
import {
  daysQuery,
  deviceQuery,
  ipQuery,
  linkQuery,
  type DeviceFilters,
  type IpFilters,
  type RiskSearch,
} from '../lib/risk';

// A17's risk reads (MOD-09-ADM-03 part c, P-0795). Counts and reputation change slowly: they are
// read on opening and on demand, with no polling. The device and IP filters are not in the URL,
// and an IP address is never put in a query key's URL or a saved view (Q5).

export const crossBorderQuery = (search: RiskSearch) =>
  queryOptions({
    queryKey: ['safety', 'risk', 'cross_border', daysQuery(search)],
    queryFn: () =>
      call(
        api.GET('/admin/v1/risk/cross-border', { params: { query: daysQuery(search) as never } }),
      ),
    retry: false,
  });

export const blocksQuery = (search: RiskSearch) =>
  queryOptions({
    queryKey: ['safety', 'risk', 'blocks', daysQuery(search)],
    queryFn: () =>
      call(api.GET('/admin/v1/risk/blocks', { params: { query: daysQuery(search) as never } })),
    retry: false,
  });

export const linksQuery = (user: string, cursor?: string) =>
  queryOptions({
    queryKey: ['safety', 'risk', 'links', user, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/risk/identity-links', {
          params: { query: linkQuery(user, cursor) as never },
        }),
      ),
    retry: false,
  });

export const devicesQuery = (filters: DeviceFilters, cursor?: string) =>
  queryOptions({
    queryKey: ['safety', 'risk', 'devices', filters, cursor ?? null],
    queryFn: () =>
      call(
        api.GET('/admin/v1/risk/devices', {
          params: { query: deviceQuery(filters, cursor) as never },
        }),
      ),
    retry: false,
  });

export const ipsQuery = (filters: IpFilters, cursor?: string) =>
  queryOptions({
    queryKey: ['safety', 'risk', 'ips', filters, cursor ?? null],
    queryFn: () =>
      call(api.GET('/admin/v1/risk/ips', { params: { query: ipQuery(filters, cursor) as never } })),
    retry: false,
  });
