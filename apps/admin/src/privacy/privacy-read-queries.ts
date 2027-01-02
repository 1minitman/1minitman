import { keepPreviousData, queryOptions } from '@tanstack/react-query';
import { api } from '../lib/api';
import type {
  AdminExport,
  PrivacyBiometrics,
  PrivacyConsents,
  PrivacyRetention,
} from '../lib/privacy-reads';
import type { PrivacyRequest } from '../lib/privacy-requests';
import { call } from '../lib/problem';

// A36's read tabs (P-1450, TRX-1225): `privacy.requests`, each read asks for a fresh step-up when
// the API says so (the tab's LoadFailed shows the gate).

export const EXPORTS_PAGE_SIZE = 25;
export const CONSENT_HISTORY_PAGE_SIZE = 25;

export interface ExportsPage {
  items: AdminExport[];
  next_cursor: string | null;
  prev_cursor: string | null;
  has_more: boolean;
}

export const exportsQuery = (query: Record<string, string>) =>
  queryOptions({
    queryKey: ['privacy', 'exports', 'list', query],
    queryFn: async () =>
      (await call(
        api.GET('/admin/v1/privacy/exports', {
          params: { query: { limit: EXPORTS_PAGE_SIZE, ...query } },
        } as never),
      )) as ExportsPage,
    retry: false,
    placeholderData: keepPreviousData,
  });

export const consentsQuery = (query: Record<string, string>) =>
  queryOptions({
    queryKey: ['privacy', 'consents', query],
    queryFn: async () =>
      (await call(
        api.GET('/admin/v1/privacy/consents', {
          params: {
            query: query.user_id ? { limit: CONSENT_HISTORY_PAGE_SIZE, ...query } : query,
          },
        } as never),
      )) as PrivacyConsents,
    retry: false,
    placeholderData: keepPreviousData,
  });

export const retentionQuery = () =>
  queryOptions({
    queryKey: ['privacy', 'retention'],
    queryFn: async () =>
      (await call(api.GET('/admin/v1/privacy/retention', {} as never))) as PrivacyRetention,
    retry: false,
  });

export const biometricsQuery = () =>
  queryOptions({
    queryKey: ['privacy', 'biometrics'],
    queryFn: async () =>
      (await call(api.GET('/admin/v1/privacy/biometrics', {} as never))) as PrivacyBiometrics,
    retry: false,
  });

export const REQUESTS_PAGE_SIZE = 25;

export interface RequestsPage {
  items: PrivacyRequest[];
  next_cursor: string | null;
  prev_cursor: string | null;
  has_more: boolean;
}

/** P-1451 (TRX-1226): the privacy request register. */
export const requestsQuery = (query: Record<string, string>) =>
  queryOptions({
    queryKey: ['privacy', 'requests', 'list', query],
    queryFn: async () =>
      (await call(
        api.GET('/admin/v1/privacy/requests', {
          params: { query: { limit: REQUESTS_PAGE_SIZE, ...query } },
        } as never),
      )) as RequestsPage,
    retry: false,
    placeholderData: keepPreviousData,
  });
