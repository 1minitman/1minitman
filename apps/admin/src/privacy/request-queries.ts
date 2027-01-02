import { queryOptions, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import {
  putEvidence,
  sha256Hex,
  type EvidenceMimeType,
  type EvidenceUpload,
  type EvidenceUploadBody,
} from '../lib/evidence-upload';
import { useActionKey } from '../lib/idempotency';
import type { PrivacyRequest } from '../lib/privacy-requests';
import { call, problemOf, type ApiProblem } from '../lib/problem';

// The request page's reads and writes (P-1452, TRX-1227): `privacy.requests`. Each write has its
// own `Idempotency-Key` (kept for a retry of the same send) and asks for a step-up when the API
// does. The address reveal takes no key: a value is never kept for a replay (GAP-MOD16-55).
// P-1458 adds Start export and Rectify birth date (an approval request, 202).

export interface Evidence {
  id: string;
  mime_type: string;
  bytes: number;
  status: 'quarantine' | 'processing' | 'active' | 'rejected' | 'deleted';
  listed: boolean;
  created_at: string;
  deleted_at: string | null;
}

export const requestQuery = (id: string) =>
  queryOptions({
    queryKey: ['privacy', 'requests', 'one', id],
    queryFn: async () =>
      (await call(
        api.GET('/admin/v1/privacy/requests/{id}', { params: { path: { id } } } as never),
      )) as PrivacyRequest,
    retry: false,
  });

export const evidenceQuery = (id: string) =>
  queryOptions({
    queryKey: ['privacy', 'requests', 'evidence', id],
    queryFn: async () =>
      (
        (await call(
          api.GET('/admin/v1/privacy/requests/{id}/evidence', {
            params: { path: { id } },
          } as never),
        )) as { items: Evidence[] }
      ).items,
    retry: false,
  });

export type WriteOutcome<T> =
  { kind: 'done'; value: T } | { kind: 'refused'; problem: ApiProblem } | { kind: 'cancelled' };

export type RequestAction = 'work' | 'complete' | 'reject' | 'withdraw';

const PATHS: Record<Exclude<RequestAction, 'work'>, string> = {
  complete: '/admin/v1/privacy/requests/{id}/complete',
  reject: '/admin/v1/privacy/requests/{id}/reject',
  withdraw: '/admin/v1/privacy/requests/{id}/withdraw',
};

/** One request's writes. A success refreshes the request, the register and the exports. */
export const useRequestWrites = (id: string) => {
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const key = useActionKey();
  const uploadKey = useActionKey();
  const completeKey = useActionKey();
  // An upload whose complete has not answered yet (P-1479), kept for a retry of the same file.
  const kept = useRef<{ body: string; upload: EvidenceUpload }>(undefined);
  const [busy, setBusy] = useState(false);

  const settle = async <T>(work: () => Promise<T>): Promise<WriteOutcome<T>> => {
    setBusy(true);
    try {
      const value = await work();
      await queryClient.invalidateQueries({ queryKey: ['privacy'] });
      return { kind: 'done', value };
    } catch (error) {
      if (isStepUpCancelled(error)) return { kind: 'cancelled' };
      return { kind: 'refused', problem: problemOf(error) };
    } finally {
      setBusy(false);
    }
  };

  const run = <T>(label: string, send: () => Promise<unknown>) =>
    settle(async () => (await stepUp.run(send, label)) as T);

  const write = (action: RequestAction, label: string, body: Record<string, unknown>) =>
    run<PrivacyRequest>(label, () =>
      key.run(body, (header) =>
        action === 'work'
          ? call(
              api.PATCH('/admin/v1/privacy/requests/{id}', {
                params: { path: { id }, header },
                body,
              } as never),
            )
          : call(
              api.POST(
                PATHS[action] as '/admin/v1/privacy/requests/{id}/complete',
                {
                  params: { path: { id }, header },
                  body,
                } as never,
              ),
            ),
      ),
    );

  const reveal = (label: string, reason: string) =>
    run<{ contact_email: string | null; reveal_until: string }>(label, () =>
      call(
        api.POST('/admin/v1/privacy/requests/{id}/reveal', {
          params: { path: { id } },
          body: { reason },
        } as never),
      ),
    );

  const viewEvidence = (label: string, evidenceId: string, reason: string) =>
    run<{ url: string; expires_at: string }>(label, () =>
      call(
        api.POST('/admin/v1/privacy/requests/{id}/evidence/{evidenceId}/view', {
          params: { path: { id, evidenceId } },
          body: { reason },
        } as never),
      ),
    );

  // P-1458 (TRX-1233).
  const startExport = (label: string, reason: string) =>
    run<{ status: string }>(label, () =>
      key.run({ reason }, (header) =>
        call(
          api.POST('/admin/v1/privacy/requests/{id}/export', {
            params: { path: { id }, header },
            body: { reason },
          } as never),
        ),
      ),
    );

  const rectify = (label: string, body: Record<string, unknown>) =>
    run<{ approval_id: string; expires_at: string }>(label, () =>
      key.run(body, (header) =>
        call(
          api.POST('/admin/v1/privacy/requests/{id}/rectify-birth-date', {
            params: { path: { id }, header },
            body,
          } as never),
        ),
      ),
    );

  /**
   * P-1479 (TRX-1254): hash, ask for the URL, `PUT` the file, complete. Each API call has its own
   * key and step-up. The upload is kept until complete answers, so a retry of the same file and
   * reason after a lost answer or a failed `PUT` reuses its URL while it is valid, rather than
   * leaving a second file in quarantine.
   */
  const uploadEvidence = (label: string, file: Blob, mimeType: EvidenceMimeType, reason: string) =>
    settle(async () => {
      const body: EvidenceUploadBody = {
        mime_type: mimeType,
        bytes: file.size,
        sha256: await sha256Hex(await file.arrayBuffer()),
        reason,
      };
      const text = JSON.stringify(body);
      const reuse =
        kept.current?.body === text && Date.parse(kept.current.upload.expires_at) > Date.now();
      const upload = reuse
        ? kept.current!.upload
        : await stepUp.run(
            () =>
              uploadKey.run(body, (header) =>
                call(
                  api.POST('/admin/v1/privacy/requests/{id}/evidence/upload-url', {
                    params: { path: { id }, header },
                    body,
                  } as never),
                ),
              ) as Promise<EvidenceUpload>,
            label,
          );
      kept.current = { body: text, upload };
      await putEvidence(upload, file);
      const evidenceId = upload.evidence_id;
      try {
        const done = (await stepUp.run(
          () =>
            completeKey.run({ evidenceId }, (header) =>
              call(
                api.POST('/admin/v1/privacy/requests/{id}/evidence/{evidenceId}/complete', {
                  params: { path: { id, evidenceId }, header },
                } as never),
              ),
            ),
          label,
        )) as Evidence;
        kept.current = undefined;
        return done;
      } catch (error) {
        // Any answer ends the upload (a mismatch deletes it); only a lost one keeps it.
        if (problemOf(error).status !== 0 && !isStepUpCancelled(error)) kept.current = undefined;
        throw error;
      }
    });

  return { write, reveal, viewEvidence, startExport, rectify, uploadEvidence, busy };
};
