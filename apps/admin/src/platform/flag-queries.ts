import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useHolds } from '../access/rbac-queries';
import type { SentRequest } from '../access/rbac-ui';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { killBody, type Flag, type FlagCreateBody, type FlagPatchBody } from '../lib/flags';
import { t } from '../lib/i18n';
import { createActionKey, type ActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf } from '../lib/problem';
import { collectPages } from '../lib/rbac';

// The A31a/b reads and writes (MOD-02-ADM-01a). The flag list comes whole (a few dozen flags),
// so the board's filter runs in the page. A change is a request a second admin approves (202);
// turning an enabled kill switch off runs at once (200, rule 7). Every write takes "Confirm it's
// you" when the API asks for it, and keeps its idempotency key until it gets an answer.

/** Where flag changes are filed in approvals and the audit log (`config-executors.ts`). */
export const FLAG_TARGET = 'feature_flags';

/** The span first asked of the audit log for a flag's history: the API's own ceiling. */
const HISTORY_DAYS = 366;

export const flagsQuery = queryOptions({
  queryKey: ['flags', 'list'],
  queryFn: () =>
    collectPages((cursor) =>
      call(api.GET('/admin/v1/config/flags', { params: { query: { limit: 100, cursor } } })),
    ),
  retry: false,
});

/** A flag and its `ETag` (its version), which a change sends back as `If-Match`. */
export interface FlagRead {
  flag: Flag;
  etag: string;
}

const readFlag = async (key: string): Promise<FlagRead> => {
  const pending = api.GET('/admin/v1/config/flags/{key}', { params: { path: { key } } });
  const flag = await call(pending);
  const { response } = await pending;
  return { flag, etag: response.headers.get('etag') ?? '' };
};

export const flagQuery = (key: string) =>
  queryOptions({ queryKey: ['flags', 'one', key], queryFn: () => readFlag(key), retry: false });

export const flagOverridesQuery = (key: string) =>
  queryOptions({
    queryKey: ['flags', 'overrides', key],
    queryFn: () =>
      collectPages((cursor) =>
        call(
          api.GET('/admin/v1/config/flags/{key}/overrides', {
            params: { path: { key }, query: { limit: 100, cursor } },
          }),
        ),
      ),
    retry: false,
  });

/**
 * A flag's changes from the audit log, newest first: only for an admin who may read the log
 * (GAP-MOD02-43). `enabled` is false otherwise, and the page shows no history.
 */
export const useFlagHistory = (key: string) => {
  const { holds } = useHolds();
  const allowed = holds('audit.read');
  const query = useQuery({
    queryKey: ['flags', 'history', key],
    queryFn: async () => {
      // The widest span the API allows is admin-managed (`admin.audit_query_max_days`, at most
      // 366): ask for a year, and when refused, for the limit the refusal names.
      const read = (days: number) => {
        const to = new Date(Date.now() + 60_000);
        const from = new Date(to.getTime() - days * 86_400_000);
        return call(
          api.GET('/admin/v1/audit', {
            params: {
              query: {
                limit: 25,
                target_type: FLAG_TARGET,
                target_id: key,
                from: from.toISOString(),
                to: to.toISOString(),
              },
            },
          }),
        );
      };
      try {
        return await read(HISTORY_DAYS);
      } catch (failure) {
        const limit = problemOf(failure).limit;
        if (problemOf(failure).reason === 'validation' && typeof limit === 'number' && limit > 0) {
          return read(limit);
        }
        throw failure;
      }
    },
    enabled: allowed,
    retry: false,
  });
  return { allowed, query };
};

/**
 * Flag requests still waiting (GAP-MOD02-48): every one with `approvals.read`, otherwise the
 * admin's own, and the page says so.
 */
export const useFlagRequests = () => {
  const { holds, me } = useHolds();
  const tab = holds('approvals.read') ? 'all' : 'mine';
  const query = useQuery({
    queryKey: ['flags', 'requests', tab],
    queryFn: () =>
      collectPages((cursor) =>
        call(
          api.GET('/admin/v1/approvals', {
            params: {
              query: { tab, target_type: FLAG_TARGET, status: 'pending', limit: 100, cursor },
            },
          }),
        ),
      ),
    enabled: me !== undefined,
    retry: false,
  });
  const requests = query.data ?? [];
  return {
    requests,
    onlyMine: tab === 'mine',
    pendingFor: (key: string) => requests.filter((request) => request.target_id === key),
  };
};

export type FlagWrite =
  | { op: 'create'; body: FlagCreateBody }
  | { op: 'change'; flag: Flag; etag: string; body: FlagPatchBody }
  | { op: 'kill'; flag: Pick<Flag, 'key'>; reason: string };

/** A write ends as a request sent for approval, or (a kill) the flag off now. */
export type FlagOutcome = { sent: SentRequest } | { killed: Flag };

const STEP_UP = {
  create: 'admin.step_up.action_create_flag',
  change: 'admin.step_up.action_change_flag',
  kill: 'admin.step_up.action_kill_flag',
} as const;

const send = async (write: FlagWrite, key: ActionKey): Promise<FlagOutcome> => {
  if (write.op === 'create') {
    return {
      sent: await key.run(write, (header) =>
        call(api.POST('/admin/v1/config/flags', { params: { header }, body: write.body })),
      ),
    };
  }
  const body = write.op === 'kill' ? killBody(write.reason) : write.body;
  // A kill reads the flag's version just before it is sent: it turns the flag off whatever
  // changed since the list was read. A change keeps the version the editor opened.
  const etag = write.op === 'kill' ? (await readFlag(write.flag.key)).etag : write.etag;
  const answer = await key.run(write, (header) =>
    call(
      api.PATCH('/admin/v1/config/flags/{key}', {
        params: {
          path: { key: write.flag.key },
          // A change made since the version was read is refused (412), not overwritten.
          header: { ...header, 'if-match': etag },
        },
        body,
      }),
    ),
  );
  return 'approval_id' in answer ? { sent: answer } : { killed: answer };
};

/** One key per kind of write and flag, kept while a try got no answer (as the A08 writes). */
export const createFlagWriteKeys = (newKey: () => ActionKey = () => createActionKey()) => {
  const keys = new Map<string, ActionKey>();
  return (write: FlagWrite): ActionKey => {
    const slot = write.op === 'create' ? 'create' : `${write.op}:${write.flag.key}`;
    const key = keys.get(slot) ?? newKey();
    keys.set(slot, key);
    return key;
  };
};

export const useFlagWrite = () => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [keyFor] = useState(() => createFlagWriteKeys());
  return useMutation({
    mutationFn: (write: FlagWrite) =>
      stepUp.run(() => send(write, keyFor(write)), t(STEP_UP[write.op])),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['flags'] }),
  });
};

/** The sentence for a refused write: this page's own where it has one, or the shared one. */
export const flagRefusal = (failure: unknown) => {
  const problem = problemOf(failure);
  if (problem.reason === 'duplicate') return t('admin.flags.refused_duplicate');
  if (problem.reason === 'precondition_failed') return t('admin.flags.refused_changed');
  return problemMessage(problem);
};

export { isStepUpCancelled };
