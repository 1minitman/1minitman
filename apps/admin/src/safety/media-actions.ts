import { useToast } from '@1minitman/ui-web';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { createActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf, type ApiProblem } from '../lib/problem';

// A13's writes (MOD-04-ADM-01, P-0891; rules 16–21): claim and release a media's cases, decide
// one media, decide several, decide a prompt answer. Each carries an Idempotency-Key and goes
// through step-up when the API asks; decisions carry the admin's reason. A refusal the reviewer can
// act on comes back as its own outcome (the screen words it); any other is a toast. Every answer
// reads the queue and the media again.

export type ModerationRefusal =
  'already_claimed' | 'illegal_state' | 'media_not_ready' | 'not_found' | 'validation';

export type ModerationOutcome =
  | { kind: 'done' }
  | {
      kind: 'refused';
      why: ModerationRefusal;
      paths: string[];
      /** P-1021 (C2): a 422's fields with their codes, for a dialog that says them under each. */
      problem: ApiProblem;
    }
  | { kind: 'kept' }
  | { kind: 'cancelled' };

const REFUSALS: ReadonlySet<string> = new Set([
  'already_claimed',
  'illegal_state',
  'media_not_ready',
  'not_found',
  'validation',
]);

export const useModerationActions = () => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const refresh = () => queryClient.invalidateQueries({ queryKey: ['safety', 'media'] });

  const run = async (
    label: string,
    body: Record<string, unknown>,
    send: (header: Record<string, string>) => Promise<unknown>,
    done: string,
  ): Promise<ModerationOutcome> => {
    const key = createActionKey();
    setBusy(true);
    try {
      await stepUp.run(() => key.run(body, send), label);
      await refresh();
      toast.show({ tone: 'success', message: done });
      return { kind: 'done' };
    } catch (error) {
      if (isStepUpCancelled(error)) return { kind: 'cancelled' };
      const problem = problemOf(error);
      if (REFUSALS.has(problem.reason)) {
        await refresh();
        return {
          kind: 'refused',
          why: problem.reason as ModerationRefusal,
          paths: problem.errors.map((item) => item.path),
          problem,
        };
      }
      toast.show({ tone: 'error', message: problemMessage(problem) });
      return { kind: 'kept' };
    } finally {
      setBusy(false);
    }
  };

  const claim = (mediaId: string) =>
    run(
      t('admin.media.claim'),
      { action: 'claim', mediaId },
      (header) =>
        call(
          api.POST('/admin/v1/media/{id}/claim', {
            params: { path: { id: mediaId }, header },
          } as never),
        ),
      t('admin.media.claimed'),
    );

  const release = (mediaId: string) =>
    run(
      t('admin.media.release'),
      { action: 'release', mediaId },
      (header) =>
        call(
          api.POST('/admin/v1/media/{id}/release', {
            params: { path: { id: mediaId }, header },
            body: {},
          } as never),
        ),
      t('admin.media.released'),
    );

  const decide = (mediaId: string, body: Record<string, string>) =>
    run(
      t('admin.media.decide'),
      body,
      (header) =>
        call(
          api.POST('/admin/v1/media/{id}/decide', {
            params: { path: { id: mediaId }, header },
            body,
          } as never),
        ),
      t(`admin.media.done_${body.decision as 'approve' | 'reject' | 'hide' | 'escalate'}`),
    );

  const bulkDecide = (
    decision: 'approve' | 'reject',
    mediaIds: string[],
    reason: string,
    reasonCode?: string,
  ) => {
    const body: Record<string, unknown> = { decision, media_ids: mediaIds, reason: reason.trim() };
    if (decision === 'reject' && reasonCode) body.reason_code = reasonCode;
    return run(
      t('admin.media.bulk_decide'),
      body,
      (header) =>
        call(api.POST('/admin/v1/media/bulk-decide', { params: { header }, body } as never)),
      t('admin.media.bulk_done', { count: mediaIds.length }),
    );
  };

  const decidePrompt = (
    answerId: string,
    decision: 'approve' | 'remove',
    reason: string,
    reasonCode?: string,
  ) => {
    const body: Record<string, string> = { decision, reason: reason.trim() };
    if (decision === 'remove' && reasonCode) body.reason_code = reasonCode;
    return run(
      t('admin.media.prompt_decide'),
      body,
      (header) =>
        call(
          api.POST('/admin/v1/prompts/{id}/decide', {
            params: { path: { id: answerId }, header },
            body,
          } as never),
        ),
      t(decision === 'approve' ? 'admin.media.prompt_approved' : 'admin.media.prompt_removed'),
    );
  };

  return { claim, release, decide, bulkDecide, decidePrompt, busy };
};
