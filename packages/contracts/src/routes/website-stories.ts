import { createRoute } from '@hono/zod-openapi';
import type { ProblemCode } from '../errors/registry';
import {
  InvestorContactRequestSchema,
  StoryPartnerTokenRequestSchema,
  StoryPartnerTokenResultSchema,
  StorySubmissionRequestSchema,
  WebsiteSubmissionReceiptSchema,
} from '../schemas/website-stories';
import { NO_AUTH, problemResponses, RATE_LIMIT_POLICY_EXTENSION } from './operation';

// MOD-15-API-09 part b (P-0913; TRX-688; [WEB §5.5], [WEB W27], [WEB §3.12]; GAP-MOD15-12): the
// website's investor enquiry, story share and a story partner's confirm or decline by token.

const json = <T>(schema: T) => ({ content: { 'application/json': { schema } }, required: true });

const TOKEN_PIPELINE = [
  'unsupported_media_type',
  'csrf_failed',
  'rate_limited',
  'idempotency_key_required',
  'idempotency_key_reused',
  'idempotency_in_progress',
  'maintenance',
  'dependency_unavailable',
] as const satisfies readonly ProblemCode[];

/** The token pipeline plus the form token's checks (missing, used, too soon). */
const FORM_PIPELINE = [
  ...TOKEN_PIPELINE,
  'validation',
  'not_found',
  'expired',
  'cooldown',
  'bad_request',
] as const satisfies readonly ProblemCode[];

const received = {
  description: 'Received. `Cache-Control: no-store`.',
  content: { 'application/json': { schema: WebsiteSubmissionReceiptSchema } },
};

/** `POST /public/v1/investor-contact`. */
export const publicInvestorContactRoute = createRoute({
  method: 'post',
  path: '/investor-contact',
  tags: ['Website'],
  summary: 'Send an investor enquiry',
  description:
    'An investor enquiry ([WEB §5.5]) through the public form pipeline (`investor_contact`), stored as a contact submission of kind `investor` for the IR inbox. Organisation, role, investor type, cheque size label and how they heard are sealed with the row. No acknowledgement e-mail yet (GAP-MOD15-15) and no document is ever sent automatically. Answers the `W-n` reference only.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: { body: json(InvestorContactRequestSchema) },
  responses: { ...problemResponses(...FORM_PIPELINE), 202: received },
});

/** `POST /public/v1/stories/submissions`. */
export const publicStorySubmissionRoute = createRoute({
  method: 'post',
  path: '/stories/submissions',
  tags: ['Website'],
  summary: 'Share a couple’s story',
  description:
    'A story share ([WEB W27]) through the public form pipeline (`story_submission`), stored as a contact submission of kind `story` with one consent row per partner. Each partner gets W08 with their own link to confirm or decline, good for `stories.confirm_token_days` (7, [WEB §3.12]); neither is confirmed by sending the form. While either address already has a pending link, nothing is stored or sent and the answer is the same 202 with a reference shaped like a real one, so the form cannot be used to mail an address repeatedly or to learn whether it is in a story. Up to 3 clean `story_photo` uploads may come with it, only when the photos consent is ticked (P-1179, GAP-MOD15-30); they are attached to the submission and each partner’s W08 states how many there are. Nothing is published from here: an editor writes the story. Answers the `W-n` reference only.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: { body: json(StorySubmissionRequestSchema) },
  responses: { ...problemResponses(...FORM_PIPELINE, 'media_not_ready'), 202: received },
});

/** `POST /public/v1/stories/confirm`. */
export const publicStoryPartnerTokenRoute = createRoute({
  method: 'post',
  path: '/stories/confirm',
  tags: ['Website'],
  summary: 'Confirm or decline a story with the token from W08',
  description:
    'A story’s partner confirms it, or declines it before confirming, or withdraws a confirmation (DN-18). A token no story holds, already withdrawn, or used to confirm already (for a second confirm) is 404 `not_found` (`token_invalid`); a token never confirmed and older than `stories.confirm_token_days` is 410 `expired` (`token_expired`). A decline records no confirmation.',
  security: NO_AUTH,
  [RATE_LIMIT_POLICY_EXTENSION]: 'public.forms',
  request: { body: json(StoryPartnerTokenRequestSchema) },
  responses: {
    ...problemResponses(...TOKEN_PIPELINE, 'validation', 'not_found', 'expired'),
    200: {
      description: 'Done. `Cache-Control: no-store`.',
      content: { 'application/json': { schema: StoryPartnerTokenResultSchema } },
    },
  },
});
