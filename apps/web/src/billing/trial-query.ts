import { api } from '../lib/api';
import type { TrialEligibility } from '../lib/billing-trial';
import { call, retryUnlessRefused } from '../lib/problem';

/**
 * `GET /v1/billing/trial` (P-0920), shared by the trial card and the plan offers, which hide
 * Premium while a trial runs (coordinator, 24 Dec 2026, Q3): one request, one cache entry.
 */
export const trialQuery = {
  queryKey: ['trial'],
  retry: retryUnlessRefused,
  queryFn: () => call(api.GET('/v1/billing/trial')) as Promise<TrialEligibility>,
};
