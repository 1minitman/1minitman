import type { FieldCode } from '@1minitman/contracts';
import type { SendMessageRefusal } from '@1minitman/db';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import type { AbuseRuleEvaluator } from '../../member-identity';
import { messageSurface, bodyHash, charCount } from '../domain/send';
import { messageViews, type MessageView } from './chat';
import type { ChatReader, ChatSigner } from './chat-ports';
import { scrubbed } from './scrub';
import type { PublishToUser, SendLimiter, SendStore } from './send-ports';

// `POST /v1/conversations/{id}/messages` (MOD-08-API-06, P-0450; rules 8, 9, 13–15 and 20–24;
// TRX-257). The order: the conversation, the body's length, the entitlements, the rate limits, the
// abuse filter, then `send_message()` (migration 0084), which re-checks the conversation and the
// block, takes the slot and writes everything in one call. A refusal the member can retry from
// ES6 leaves a failure row with a hash of the body. Nothing here logs a body (rule 24), and every store call that carries
// the body goes through `scrubbed` (a failed query's message holds its parameters).

export interface SendMessageRequest {
  client_msg_id: string;
  kind: 'text' | 'voice' | 'image';
  body?: string | undefined;
  effect_key?: string | undefined;
  reply_to?: string | undefined;
  attachments?: { media_id: string; position: number }[] | undefined;
}

export interface MessageSenderDeps {
  store: SendStore;
  reader: ChatReader;
  signer: ChatSigner;
  entitlements: EntitlementResolver;
  abuse: AbuseRuleEvaluator;
  limit: SendLimiter;
  publish: PublishToUser;
  logger: Logger;
}

const invalid = (path: string, code: FieldCode, message: string) =>
  new ProblemError('validation', { errors: [{ path, code, message }] });

/** The refusals that are the request's own fault, as 422 field errors. */
const INPUT_ERRORS: Partial<Record<SendMessageRefusal, [string, FieldCode, string]>> = {
  client_id_reused: ['client_msg_id', 'invalid_format', 'This id was used for another message.'],
  reply_not_found: ['reply_to', 'invalid_format', 'No such message in this conversation.'],
  effect_not_allowed: ['effect_key', 'invalid_format', 'This effect is not available.'],
  media_not_usable: ['attachments', 'invalid_format', 'An attachment is not ready to send.'],
  too_many_images: ['attachments', 'out_of_range', 'Too many images.'],
  voice_too_long: ['attachments', 'too_long', 'The voice note is too long.'],
};

export const createMessageSender = (deps: MessageSenderDeps) => {
  const fail = async (
    memberId: string,
    conversationId: string,
    request: SendMessageRequest,
    reason: 'safety_filter' | 'conversation_limit' | 'restricted' | 'rate_limited',
    ruleIds: string[] = [],
  ) => {
    await scrubbed('chat send', () =>
      deps.store.recordFailure(memberId, {
        senderId: memberId,
        conversationId,
        clientMsgId: request.client_msg_id,
        reason,
        ruleIds,
        bodyHash: bodyHash(request.body),
      }),
    );
  };

  const announce = async (to: string[], message: MessageView) => {
    for (const userId of to) {
      try {
        await deps.publish(userId, { type: 'message.new', data: { message } });
      } catch (error) {
        // Best effort: the thread read is the fallback (TR §4.2).
        deps.logger.warn('message frame not published', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
  };

  return {
    async send(
      memberId: string,
      conversationId: string,
      request: SendMessageRequest,
      locale: string,
    ) {
      const context = await deps.store.context(memberId, conversationId);
      if (!context) throw new ProblemError('not_found');
      if (request.body !== undefined && charCount(request.body) > context.maxChars) {
        throw invalid('body', 'too_long', 'The message is too long.');
      }
      // Rule 8: sending needs chat.full; rule 11: an effect needs chat.message_effects.
      const resolved = await deps.entitlements.resolve(memberId);
      const has: Partial<Record<string, unknown>> = resolved?.entitlements ?? {};
      if (has['chat.full'] !== true) {
        throw new ProblemError('entitlement', { entitlement: 'chat.full', upsell: 'D15' });
      }
      if (request.effect_key !== undefined && has['chat.message_effects'] !== true) {
        throw new ProblemError('entitlement', {
          entitlement: 'chat.message_effects',
          upsell: 'D15',
        });
      }
      // Rule 21: 30 a minute and 1,000 a day.
      for (const policy of ['messages.user', 'messages.daily'] as const) {
        const check = await deps.limit(policy, memberId);
        if (check.outcome === 'limited' || check.outcome === 'locked') {
          await fail(memberId, conversationId, request, 'rate_limited');
          throw new ProblemError('rate_limited', {
            retry_after_seconds: check.retryAfterSeconds,
          });
        }
        if (check.outcome === 'unavailable' && check.refuse) {
          throw new ProblemError('dependency_unavailable');
        }
      }
      // P-0862 (GAP-MOD08-67): an attachment still on its way (processing, moderation pending or
      // flagged, a voice note without its transcript) is 409 media_not_ready, so the client
      // retries; a rejected one, another kind or one not the sender's stays the definer's 422.
      const mediaIds = (request.attachments ?? []).map((a) => a.media_id);
      if (mediaIds.length > 0 && (await deps.store.mediaNotReady(memberId, mediaIds))) {
        throw new ProblemError('media_not_ready');
      }
      // Rule 14: block_inline refuses (never stored); warn_receiver stores the message warned. A
      // voice note is checked by its transcript, on the same surface and at every send (P-0804).
      // Past the readiness check, no transcript means it is not the sender's chat voice note.
      let text = request.body;
      if (request.kind === 'voice') {
        const mediaId = request.attachments?.[0]?.media_id;
        const transcript = mediaId ? await deps.store.voiceTranscript(memberId, mediaId) : null;
        if (transcript === null) {
          throw invalid('attachments', 'not_allowed', 'This voice note cannot be sent.');
        }
        text = transcript;
      }
      let verdict: 'clean' | 'warned' = 'clean';
      let flags: string[] = [];
      if (text !== undefined) {
        const check = await deps.abuse.evaluate({
          surface: messageSurface({
            messageCount: context.messageCount,
            earlyCount: context.earlyCount,
          }),
          text,
          locale,
          userId: memberId,
          subjectRef: conversationId,
        });
        if (check.blocked) {
          const ruleIds = check.matches
            .filter((m) => m.action === 'block_inline')
            .map((m) => m.ruleId);
          await fail(memberId, conversationId, request, 'safety_filter', ruleIds);
          throw new ProblemError('safety_filter');
        }
        const warned = check.matches.filter((m) => m.action === 'warn_receiver');
        if (warned.length > 0) {
          verdict = 'warned';
          flags = warned.map((m) => m.key);
        }
      }
      const slots = has['chat.open_conversations'];
      const sent = await scrubbed('chat send', () =>
        deps.store.send(memberId, {
          conversationId,
          senderId: memberId,
          clientMsgId: request.client_msg_id,
          kind: request.kind,
          body: request.body ?? null,
          replyTo: request.reply_to ?? null,
          effectKey: request.effect_key ?? null,
          mediaIds: [...(request.attachments ?? [])]
            .sort((a, b) => a.position - b.position)
            .map((a) => a.media_id),
          safetyVerdict: verdict,
          safetyFlags: flags,
          // Rule 8: Premium holds a number of slots; Gold (null) is unlimited.
          slotLimit: typeof slots === 'number' ? slots : null,
        }),
      );
      if (!sent.ok) {
        switch (sent.refusal) {
          case 'not_participant':
            throw new ProblemError('not_found');
          case 'not_live':
            // A block reads exactly as a conversation that is no longer live (coordinator).
            throw new ProblemError('conversation_not_live');
          case 'conversation_limit':
            await fail(memberId, conversationId, request, 'conversation_limit');
            throw new ProblemError('conversation_limit', { upsell: 'D15' });
          case 'restricted':
            await fail(memberId, conversationId, request, 'restricted');
            throw new ProblemError('restricted');
          default: {
            const [path, code, message] = INPUT_ERRORS[sent.refusal]!;
            throw invalid(path, code, message);
          }
        }
      }
      const row = await deps.reader.message(memberId, conversationId, sent.messageId);
      if (!row) throw new Error('sent message not readable');
      const [message] = await messageViews([row], deps.signer, memberId);
      if (!message) throw new Error('sent message not readable');
      // A replay is the original: it was announced when it was first sent.
      if (!sent.replayed) await announce([context.otherUserId, memberId], message);
      return { message, replayed: sent.replayed };
    },
  };
};

export type MessageSender = ReturnType<typeof createMessageSender>;
