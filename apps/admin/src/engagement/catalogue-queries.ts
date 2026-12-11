import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import type { SentRequest } from '../access/rbac-ui';
import { api } from '../lib/api';
import {
  LABEL_PREFIX,
  textId,
  type AnyRow,
  type CatalogueKind,
  type KindRows,
} from '../lib/catalogues';
import { call } from '../lib/problem';
import { collectPages } from '../lib/rbac';
import { createKeyedActions } from '../platform/config-queries';

// The `/admin/v1/catalogues/*` reads and writes for A24d and A24e (MOD-02-ADM-03a, -03b). Every
// read needs `catalogues.manage`; a write carries a reason (S) and no step-up. A report reason's
// handling, and a new report reason, are requests a second admin approves (202, under
// `abuse_rules.manage`); the rest save at once. A change sends the row's content `ETag` back as
// `If-Match` (TRX-130 (1)).

/** Where report-reason requests are filed in approvals (the API's executors). */
export const REPORT_REASON_TARGET = 'report_reason';

/** A 202's request, or null for a change that saved at once (200, 201). */
export const sentRequest = (answer: unknown): SentRequest | null =>
  typeof answer === 'object' &&
  answer !== null &&
  'approval_id' in answer &&
  'expires_at' in answer &&
  typeof answer.approval_id === 'string' &&
  typeof answer.expires_at === 'string'
    ? { approval_id: answer.approval_id, expires_at: answer.expires_at }
    : null;

type Items<K extends CatalogueKind> = { items: KindRows[K][] };
type Answer<T> = { data?: T; error?: unknown; response: Response };

const list = async (kind: CatalogueKind): Promise<AnyRow[]> => {
  const tag = <K extends CatalogueKind>(k: K, answer: Items<K>) =>
    answer.items.map((row) => ({ kind: k, row }) as AnyRow);
  switch (kind) {
    case 'prompts':
      return tag(kind, await call(api.GET('/admin/v1/catalogues/prompts')));
    case 'vibes':
      return tag(kind, await call(api.GET('/admin/v1/catalogues/vibes')));
    case 'effects':
      return tag(kind, await call(api.GET('/admin/v1/catalogues/effects')));
    case 'options':
      return tag(kind, await call(api.GET('/admin/v1/catalogues/options')));
    case 'industries':
      return tag(kind, await call(api.GET('/admin/v1/catalogues/industries')));
    case 'languages':
      return tag(kind, await call(api.GET('/admin/v1/catalogues/languages')));
    case 'report-reasons':
      return tag(kind, await call(api.GET('/admin/v1/catalogues/report-reasons')));
  }
};

/** Every row of a kind, on or off, in the API's own order. */
export const catalogueQuery = (kind: CatalogueKind) =>
  queryOptions({ queryKey: ['catalogues', kind, 'list'], queryFn: () => list(kind), retry: false });

/** The option sets: read-only structure (rule 18), for names and order. */
export const optionSetsQuery = queryOptions({
  queryKey: ['catalogues', 'option-sets'],
  queryFn: async () => (await call(api.GET('/admin/v1/catalogues/option-sets'))).items,
  retry: false,
});

const one = (kind: CatalogueKind, id: string): Promise<Answer<KindRows[CatalogueKind]>> => {
  const number = { params: { path: { id: Number(id) } } };
  const text = { params: { path: { id } } };
  switch (kind) {
    case 'prompts':
      return api.GET('/admin/v1/catalogues/prompts/{id}', number);
    case 'vibes':
      return api.GET('/admin/v1/catalogues/vibes/{id}', number);
    case 'effects':
      return api.GET('/admin/v1/catalogues/effects/{id}', text);
    case 'options':
      return api.GET('/admin/v1/catalogues/options/{id}', number);
    case 'industries':
      return api.GET('/admin/v1/catalogues/industries/{id}', number);
    case 'languages':
      return api.GET('/admin/v1/catalogues/languages/{id}', text);
    case 'report-reasons':
      return api.GET('/admin/v1/catalogues/report-reasons/{id}', text);
  }
};

/** A row and its `ETag`, which a change sends back as `If-Match`. */
export interface RowRead {
  item: AnyRow;
  etag: string;
}

/** True when the path id can name a row of the kind: a number, or a key or code. */
export const validId = (kind: CatalogueKind, id: string) =>
  textId(kind) ? /^[A-Za-z0-9_-]{1,40}$/.test(id) : /^[1-9][0-9]{0,4}$/.test(id);

export const rowQuery = (kind: CatalogueKind, id: string) =>
  queryOptions({
    queryKey: ['catalogues', kind, 'one', id],
    queryFn: async (): Promise<RowRead> => {
      const pending = one(kind, id);
      const row = await call(pending);
      const { response } = await pending;
      return {
        item: { kind, row } as AnyRow,
        etag: response.headers.get('etag') ?? `"${row.etag}"`,
      };
    },
    retry: false,
  });

const i18nRows = (query: Record<string, string>) =>
  collectPages((cursor) =>
    call(
      api.GET('/admin/v1/i18n', {
        params: { query: { ...query, limit: 100, ...(cursor ? { cursor } : {}) } },
      }),
    ),
  );

/**
 * The API's English for a kind's labels, for an admin who may read translations
 * (GAP-MOD02-98); undefined without it, and the page falls back to the console's own English.
 */
export const useEnglishLabels = (kind: CatalogueKind): ReadonlyMap<string, string> | undefined => {
  const { holds } = useHolds();
  const allowed = holds('i18n.manage');
  const query = useQuery({
    queryKey: ['catalogues', kind, 'english'],
    queryFn: () => i18nRows({ key_prefix: LABEL_PREFIX[kind], locale: 'en' }),
    enabled: allowed,
    retry: false,
  });
  return allowed && query.data ? new Map(query.data.map((row) => [row.key, row.value])) : undefined;
};

/** One key in every language with its review state (A24e "Label", GAP-MOD02-99). */
export const useLabelTable = (key: string) => {
  const { holds } = useHolds();
  const allowed = holds('i18n.manage');
  const query = useQuery({
    queryKey: ['catalogues', 'labels', key],
    queryFn: () => i18nRows({ key }),
    enabled: allowed,
    retry: false,
  });
  return { allowed, query };
};

export interface CatalogueCreate {
  kind: CatalogueKind;
  body: Record<string, unknown>;
}

export interface CatalogueChange {
  kind: CatalogueKind;
  id: string;
  etag: string;
  body: Record<string, unknown>;
}

// The bodies are built and checked in `lib/catalogues.ts`; the casts hand them to the typed
// client per kind.
/* eslint-disable @typescript-eslint/no-explicit-any */
const post = (kind: CatalogueKind, body: any, header: { 'idempotency-key': string }) => {
  const init = { params: { header }, body };
  switch (kind) {
    case 'prompts':
      return api.POST('/admin/v1/catalogues/prompts', init);
    case 'vibes':
      return api.POST('/admin/v1/catalogues/vibes', init);
    case 'effects':
      return api.POST('/admin/v1/catalogues/effects', init);
    case 'options':
      return api.POST('/admin/v1/catalogues/options', init);
    case 'industries':
      return api.POST('/admin/v1/catalogues/industries', init);
    case 'languages':
      return api.POST('/admin/v1/catalogues/languages', init);
    case 'report-reasons':
      return api.POST('/admin/v1/catalogues/report-reasons', init);
  }
};

const patch = (change: CatalogueChange, header: { 'idempotency-key': string }) => {
  const headers = { ...header, 'if-match': change.etag };
  const number = {
    params: { path: { id: Number(change.id) }, header: headers },
    body: change.body as any,
  };
  const text = { params: { path: { id: change.id }, header: headers }, body: change.body as any };
  switch (change.kind) {
    case 'prompts':
      return api.PATCH('/admin/v1/catalogues/prompts/{id}', number);
    case 'vibes':
      return api.PATCH('/admin/v1/catalogues/vibes/{id}', number);
    case 'effects':
      return api.PATCH('/admin/v1/catalogues/effects/{id}', text);
    case 'options':
      return api.PATCH('/admin/v1/catalogues/options/{id}', number);
    case 'industries':
      return api.PATCH('/admin/v1/catalogues/industries/{id}', number);
    case 'languages':
      return api.PATCH('/admin/v1/catalogues/languages/{id}', text);
    case 'report-reasons':
      return api.PATCH('/admin/v1/catalogues/report-reasons/{id}', text);
  }
};
/* eslint-enable @typescript-eslint/no-explicit-any */

/**
 * Adds a row (201), or asks for a new report reason (202). One idempotency key per form, kept
 * while a try got no answer.
 */
export const useCatalogueCreate = () => {
  const queryClient = useQueryClient();
  const [keyFor] = useState(() => createKeyedActions());
  return useMutation({
    mutationFn: (create: CatalogueCreate) =>
      keyFor(`create:${create.kind}`)
        .run(create, (header) =>
          call(post(create.kind, create.body, header) as Promise<Answer<unknown>>),
        )
        .then(sentRequest),
    onSettled: (_data, _error, create) => {
      void queryClient.invalidateQueries({ queryKey: ['platform-requests'] });
      return queryClient.invalidateQueries({ queryKey: ['catalogues', create.kind, 'list'] });
    },
  });
};

/**
 * Changes a row (200) or asks for a change (202); a row changed since it was read is refused
 * (412), not overwritten.
 */
export const useCatalogueChange = () => {
  const queryClient = useQueryClient();
  const [keyFor] = useState(() => createKeyedActions());
  return useMutation({
    mutationFn: (change: CatalogueChange) =>
      keyFor(`${change.kind}:${change.id}`)
        .run(change, (header) => call(patch(change, header) as Promise<Answer<unknown>>))
        .then(sentRequest),
    // The open row is read again only after a save: after a refusal (412) the form stays, with
    // "Load the latest" (GAP-MOD02-111).
    onSuccess: (_data, change) =>
      queryClient.invalidateQueries({ queryKey: ['catalogues', change.kind, 'one', change.id] }),
    onSettled: (_data, _error, change) => {
      void queryClient.invalidateQueries({ queryKey: ['platform-requests'] });
      return queryClient.invalidateQueries({ queryKey: ['catalogues', change.kind, 'list'] });
    },
  });
};
