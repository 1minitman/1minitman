import { useToast } from '@1minitman/ui-web';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import type { SentRequest } from '../access/rbac-ui';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import {
  createBody,
  patchBody,
  ruleEtag,
  testBody,
  type AbuseRule,
  type AbuseRuleTestResult,
  type RuleDraft,
  type RuleLocale,
  type RuleSurface,
} from '../lib/abuse-rules';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { createActionKey } from '../lib/idempotency';
import { call, problemMessage, problemOf, type ApiProblem } from '../lib/problem';

// A17's abuse rule writes (MOD-09-ADM-04, P-0792; rules 28–31). A new rule and a change are each
// an approval request (202): nothing changes until a second admin approves, and the answer names
// the request. A change sends the whole rule with `If-Match` as the version it read (412 offers the
// latest). Each send has its own `Idempotency-Key` and runs through step-up when asked. The dry
// run is a read (no key): its sample is sent once and kept only in the form (rule 31).

export type RuleSendOutcome =
  | { kind: 'sent'; request: SentRequest }
  | { kind: 'stale' }
  | { kind: 'duplicate' }
  | { kind: 'invalid'; problem: ApiProblem }
  | { kind: 'kept' }
  | { kind: 'cancelled' };

export type RuleTestOutcome =
  | { kind: 'result'; result: AbuseRuleTestResult }
  | { kind: 'limited' }
  | { kind: 'invalid'; problem: ApiProblem }
  | { kind: 'failed'; problem: ApiProblem }
  /** The admin closed "Confirm it's you": nothing was sent, and nothing needs saying. */
  | { kind: 'cancelled' };

export const useRuleActions = () => {
  const toast = useToast();
  const stepUp = useStepUp();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);

  const send = async (
    label: string,
    body: Record<string, unknown>,
    request: (header: Record<string, string>) => Promise<unknown>,
  ): Promise<RuleSendOutcome> => {
    const key = createActionKey();
    setBusy(true);
    try {
      const accepted = (await stepUp.run(() => key.run(body, request), label)) as SentRequest;
      await queryClient.invalidateQueries({ queryKey: ['safety'] });
      return { kind: 'sent', request: accepted };
    } catch (error) {
      if (isStepUpCancelled(error)) return { kind: 'cancelled' };
      const problem = problemOf(error);
      if (problem.reason === 'precondition_failed') return { kind: 'stale' };
      if (problem.reason === 'duplicate') return { kind: 'duplicate' };
      if (problem.reason === 'validation') return { kind: 'invalid', problem };
      toast.show({ tone: 'error', message: problemMessage(problem) });
      return { kind: 'kept' };
    } finally {
      setBusy(false);
    }
  };

  const create = (draft: RuleDraft, reason: string) => {
    const body = createBody(draft, reason);
    return send(t('admin.rules.send_new'), body, (header) =>
      call(api.POST('/admin/v1/abuse-rules', { params: { header }, body } as never)),
    );
  };

  const change = (rule: AbuseRule, draft: RuleDraft, reason: string) => {
    const body = patchBody(draft, reason);
    return send(t('admin.rules.send_change'), body, (header) =>
      call(
        api.PATCH('/admin/v1/abuse-rules/{id}', {
          params: { path: { id: rule.id }, header: { ...header, 'if-match': ruleEtag(rule) } },
          body,
        } as never),
      ),
    );
  };

  /** A stored rule's dry run, or with no rule a new one's (GAP-MOD09-90, P-1205). */
  const dryRun = async (
    rule: AbuseRule | undefined,
    draft: RuleDraft,
    sample: string,
    surface: RuleSurface,
    locale: RuleLocale | '',
  ): Promise<RuleTestOutcome> => {
    setBusy(true);
    try {
      // P-1015: the dry run declares 403 `reauth_required` (A10), so it asks "Confirm it's you".
      const result = await stepUp.run(
        () =>
          call(
            rule
              ? api.POST('/admin/v1/abuse-rules/{id}/test', {
                  params: { path: { id: rule.id } },
                  body: testBody(draft, sample, surface, locale),
                } as never)
              : api.POST('/admin/v1/abuse-rules/test', {
                  body: testBody(draft, sample, surface, locale),
                } as never),
          ),
        t('admin.step_up.action_test_rule'),
      );
      return { kind: 'result', result: result as AbuseRuleTestResult };
    } catch (error) {
      if (isStepUpCancelled(error)) return { kind: 'cancelled' };
      const problem = problemOf(error);
      if (problem.status === 429) return { kind: 'limited' };
      if (problem.reason === 'validation') return { kind: 'invalid', problem };
      return { kind: 'failed', problem };
    } finally {
      setBusy(false);
    }
  };

  return { create, change, dryRun, busy };
};
