import type {
  CallFeedbackRequestSchema,
  CallJoinSchema,
  CallSchema,
  CallStartRequestSchema,
} from '@1minitman/contracts';
import type { z } from 'zod';
import type { MemberPrincipal } from '../../../platform/auth';

export type Call = z.infer<typeof CallSchema>;
export type CallJoin = z.infer<typeof CallJoinSchema>;
export type CallStartRequest = z.infer<typeof CallStartRequestSchema>;
export type CallFeedbackRequest = z.infer<typeof CallFeedbackRequestSchema>;

/**
 * The call lifecycle behind the five calls routes (MOD-08 plan §4.1). Deferred [OD-20]: built by
 * `MOD-08-API-D1` on the daily.co adapter. Until a service is wired, every route answers 404
 * `feature_disabled`, as it does while `calls.enabled` is off (MOD-08-API-11, TRX-270).
 */
export interface CallService {
  start(member: MemberPrincipal, conversationId: string, body: CallStartRequest): Promise<CallJoin>;
  answer(member: MemberPrincipal, callId: string): Promise<CallJoin>;
  decline(member: MemberPrincipal, callId: string): Promise<Call>;
  end(member: MemberPrincipal, callId: string): Promise<Call>;
  feedback(member: MemberPrincipal, callId: string, body: CallFeedbackRequest): Promise<void>;
}
