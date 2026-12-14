import { ProblemError } from '../../../platform/errors';
import { REASON_CREATE, REASON_UPDATE } from '../domain/catalogue';
import type {
  MacroStore,
  ReasonCreateInput,
  ReasonPatchInput,
  ReasonStore,
  ReasonView,
} from './ports';

// A17 reason codes and A14 safety macros as a service (MOD-09-API-09c, P-0501; TRX-290). Reason
// changes go to the approval engine, whose executors check them when asked and when approved;
// macro writes are the store's, each audited.

/** Files an approval request; answers the 202 body, or throws the engine's refusal. */
export type RequestApproval = (input: {
  action: string;
  targetId: string | null;
  change: Record<string, unknown>;
  reason: string;
}) => Promise<unknown>;

export interface SafetyCatalogue {
  reasons(): Promise<ReasonView[]>;
  createReason(input: ReasonCreateInput, ask: RequestApproval): Promise<unknown>;
  /** `expected` is the If-Match token; a stale one is 412 before any request is filed. */
  updateReason(
    code: string,
    expected: string,
    input: ReasonPatchInput,
    ask: RequestApproval,
  ): Promise<unknown>;
  macros: MacroStore;
}

export const createSafetyCatalogue = (deps: {
  reasons: ReasonStore;
  macros: MacroStore;
}): SafetyCatalogue => ({
  reasons: () => deps.reasons.list(),

  createReason({ reason, ...change }, ask) {
    return ask({ action: REASON_CREATE, targetId: null, change, reason });
  },

  async updateReason(code, expected, { reason, ...change }, ask) {
    if ((await deps.reasons.etag(code)) !== expected) {
      throw new ProblemError('precondition_failed', {
        detail: 'The reason code changed since it was read.',
      });
    }
    return ask({ action: REASON_UPDATE, targetId: code, change, reason });
  },

  macros: deps.macros,
});
