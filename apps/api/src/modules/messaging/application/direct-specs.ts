import { DM_SPAM_WEIGHTS_KEY, readDmSpamWeights, type FieldCode } from '@1minitman/contracts';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { ProblemError } from '../../../platform/errors';
import { signedPhoto } from '../../member-profile/application/photo-variants';
import type { CursorCodec } from '../../../platform/pagination';
import type { Logger } from '../../../platform/logger';
import type { AbuseRuleEvaluator } from '../../member-identity';
import {
  CHAT_FULL_ENTITLEMENT,
  CHAT_UPSELL,
  DIRECT_SPECS_ENTITLEMENT,
  DIRECT_SPECS_UPSELL,
  DS_CONFIG,
  DS_DEFAULTS,
  intOr,
  limitOf,
  overFairUse,
  REQUESTS_PAGE_SIZE,
  SLOTS_ENTITLEMENT,
} from '../domain/direct-specs';
import { charCount } from '../domain/send';
import { FILTER_MIN_SCORE_KEY, filterMinScore, isFiltered, spamScore } from '../domain/spam-score';
import { signChatPhoto, type ChatSigner } from './chat-ports';
import type { DirectSpecStore } from './direct-spec-ports';
import { scrubbed } from './scrub';
import type { PublishToUser } from './send-ports';

// `POST /v1/direct-specs`, `GET /v1/requests`, `POST /v1/requests/{id}/accept` and `/decline`
// (MOD-08-API-08, P-0452, TRX-264; rules 12, 13, 16–18). The writes are migration 0089's definer
// functions, so the request's server-set columns are never the member's. A block is never told:
// sending to a member who blocked you (or whom you blocked) is the 404 of a hidden profile, and
// answering a request across a block is 409 not_pending (coordinator, 12 Dec 2026). The note is
// member text: nothing here logs it, and every store call that carries it goes through
// `scrubbed` (a failed query's message holds its parameters).

export interface DirectSpecRequest {
  target_id: string;
  note: string;
  prompt_answer_id?: string | undefined;
}

export interface DirectSpecsDeps {
  store: DirectSpecStore;
  entitlements: EntitlementResolver;
  abuse: AbuseRuleEvaluator;
  signer: ChatSigner;
  codec: CursorCodec;
  publish: PublishToUser;
  logger: Logger;
  /** `dm_request.page_size`, read per call (P-1007); else REQUESTS_PAGE_SIZE. */
  pageSize?: () => number;
}

const invalid = (path: string, code: FieldCode, message: string) =>
  new ProblemError('validation', { errors: [{ path, code, message }] });

const iso = (at: Date) => at.toISOString();

export const createDirectSpecs = (deps: DirectSpecsDeps) => {
  const held = async (memberId: string): Promise<Partial<Record<string, unknown>>> =>
    (await deps.entitlements.resolve(memberId))?.entitlements ?? {};

  /** Best effort: the requests list and the chat list are the fallback (TR §4.2). */
  const announce = async (userId: string, type: string, data: Record<string, unknown>) => {
    try {
      await deps.publish(userId, { type, data });
    } catch (error) {
      deps.logger.warn('request frame not published', {
        type,
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  };

  return {
    /** D11: a Gold member's Direct Spec (rules 13, 16, 17, 18). */
    async send(memberId: string, request: DirectSpecRequest, locale: string) {
      const has = await held(memberId);
      const weekly = limitOf(has[DIRECT_SPECS_ENTITLEMENT]);
      if (weekly === 0) {
        throw new ProblemError('entitlement', {
          entitlement: DIRECT_SPECS_ENTITLEMENT,
          upsell: DIRECT_SPECS_UPSELL,
        });
      }
      const noteMax = intOr(await deps.store.config(DS_CONFIG.noteMax), DS_DEFAULTS.noteMax);
      if (charCount(request.note) > noteMax) {
        throw invalid('note', 'too_long', 'The note is too long.');
      }
      // The contact-detail filter (rule 16): a block_inline rule refuses the note.
      const check = await deps.abuse.evaluate({
        surface: 'dm_note',
        text: request.note,
        locale,
        userId: memberId,
        subjectRef: null,
      });
      if (check.blocked) throw new ProblemError('safety_filter');
      // Rule 18 (P-0782, GAP-MOD08-32): likely spam lands in Filtered. A warn or flag match on the
      // note is one signal; nothing here refuses the request, and the score is never returned.
      // The numbers are `dm_request.spam_weights` (P-1002, TRX-778); one that does not fit scores
      // with P-0782's defaults and is logged.
      const spam = readDmSpamWeights(await deps.store.config(DM_SPAM_WEIGHTS_KEY));
      if (!spam.fitted)
        deps.logger.warn('dm_request.spam_weights does not fit; using the defaults');
      const score = spamScore(
        {
          ...(await deps.store.spamSignals(memberId, spam.weights.recent_answer_days)),
          noteFlagged: check.matches.some(
            (m) => m.action === 'warn_receiver' || m.action === 'flag',
          ),
        },
        spam.weights,
      );
      const filtered = isFiltered(
        score,
        filterMinScore(await deps.store.config(FILTER_MIN_SCORE_KEY)),
      );
      const sent = await scrubbed('direct spec send', async () =>
        deps.store.send(memberId, {
          senderId: memberId,
          targetId: request.target_id,
          note: request.note,
          promptAnswerId: request.prompt_answer_id ?? null,
          spamScore: score,
          filtered,
          weekLimit: weekly,
          abroadLimit: intOr(
            await deps.store.config(DS_CONFIG.abroadFirstWeek),
            DS_DEFAULTS.abroadFirstWeek,
            0,
          ),
          expiryDays: intOr(await deps.store.config(DS_CONFIG.expiryDays), DS_DEFAULTS.expiryDays),
        }),
      );
      if (!sent.ok) {
        switch (sent.refusal) {
          case 'unreachable':
            throw new ProblemError('not_found');
          case 'restricted':
            throw new ProblemError('restricted');
          case 'profile_paused':
            // P-1441 (TRX-1216): resume to send a Direct Spec again.
            throw new ProblemError('profile_paused');
          case 'conversation_exists':
            throw new ProblemError('conversation_exists');
          case 'week_limit':
            throw new ProblemError('quota_exhausted', {
              upsell: DIRECT_SPECS_UPSELL,
              limit: weekly ?? 0,
              used: sent.used,
            });
          case 'abroad_limit':
            throw new ProblemError('quota_exhausted', {
              upsell: DIRECT_SPECS_UPSELL,
              limit: intOr(
                await deps.store.config(DS_CONFIG.abroadFirstWeek),
                DS_DEFAULTS.abroadFirstWeek,
                0,
              ),
              used: sent.used,
            });
          case 'prompt_answer_not_found':
            throw invalid('prompt_answer_id', 'invalid_format', 'No such prompt answer.');
        }
      }
      await announce(request.target_id, 'request.new', {
        request_id: sent.id,
        conversation_id: sent.conversationId,
        kind: 'direct_spec',
        status: sent.status,
      });
      return {
        id: sent.id,
        conversation_id: sent.conversationId,
        kind: 'direct_spec' as const,
        // The sender is not told their request was Filtered (P-0782): to them it is pending.
        status: sent.status === 'filtered' ? ('pending' as const) : sent.status,
        recipient_id: request.target_id,
        note: request.note,
        prompt_answer_id: request.prompt_answer_id ?? null,
        is_cross_border: sent.isCrossBorder,
        created_at: iso(sent.createdAt),
        expires_at: iso(sent.expiresAt),
      };
    },

    /** H7: the member's pending or Filtered requests, newest first (rules 12, 18). */
    async list(
      memberId: string,
      query: { list: 'pending' | 'filtered'; cursor?: string | undefined },
    ) {
      const at = deps.codec.decode(query.cursor);
      const size = deps.pageSize?.() ?? REQUESTS_PAGE_SIZE;
      const rows = await scrubbed('requests list', () =>
        deps.store.inbox(
          memberId,
          query.list,
          at ? { key: at.key, id: at.id } : undefined,
          size + 1,
        ),
      );
      const page = rows.slice(0, size);
      const items = [];
      for (const row of page) {
        // P-1106: the sender's main photo with its media id and named sizes.
        const photo = await signedPhoto(row.sender.mainPhotoMediaId, (mediaId) =>
          signChatPhoto(deps.signer, row.sender.userId, mediaId),
        );
        items.push({
          id: row.id,
          conversation_id: row.conversationId,
          kind: row.kind,
          status: row.status,
          note: row.note,
          prompt_answer_id: row.promptAnswerId,
          is_cross_border: row.isCrossBorder,
          created_at: iso(row.createdAt),
          expires_at: iso(row.expiresAt),
          // H7's card: the facts every request shows. Distance, shared specs and presence are not
          // on a request (GAP-MOD08-34).
          sender: {
            user_id: row.sender.userId,
            nickname: row.sender.nickname,
            age: row.sender.age,
            is_verified: row.sender.isVerified,
            photo_url: photo.url,
            photo_media_id: photo.mediaId,
            photo_variants: photo.variants,
            distance_band: null,
            shared_specs: [],
            active_now: false,
          },
        });
      }
      const more = rows.length > size;
      const last = page.at(-1);
      return {
        items,
        next_cursor:
          more && last
            ? deps.codec.encode({ key: last.cursorKey, id: last.id, toward: 'next' })
            : null,
        has_more: more,
      };
    },

    /** H7/H8: the recipient accepts; the chat opens and takes a slot (rule 18). */
    async accept(memberId: string, requestId: string) {
      const has = await held(memberId);
      if (has[CHAT_FULL_ENTITLEMENT] !== true) {
        throw new ProblemError('entitlement', {
          entitlement: CHAT_FULL_ENTITLEMENT,
          upsell: CHAT_UPSELL,
        });
      }
      const context = await deps.store.answerContext(memberId, requestId);
      const answered = await deps.store.accept(
        memberId,
        requestId,
        limitOf(has[SLOTS_ENTITLEMENT]),
      );
      if (!answered.ok) {
        if (answered.refusal === 'not_found') throw new ProblemError('not_found');
        if (answered.refusal === 'not_pending') throw new ProblemError('not_pending');
        throw new ProblemError('conversation_limit', { upsell: CHAT_UPSELL });
      }
      if (context) {
        await announce(context.senderId, 'request.updated', {
          request_id: requestId,
          status: 'accepted',
        });
      }
      const cap = intOr(await deps.store.config(DS_CONFIG.fairUseCap), DS_DEFAULTS.fairUseCap);
      const notice = overFairUse(await deps.store.openedToday(memberId), cap);
      return {
        conversation_id: answered.conversationId,
        ...(notice ? { notice: { key: 'chat.fair_use' as const } } : {}),
      };
    },

    /** H7: the recipient declines; the conversation closes for both. */
    async decline(memberId: string, requestId: string) {
      const context = await deps.store.answerContext(memberId, requestId);
      const answered = await deps.store.decline(memberId, requestId);
      if (!answered.ok) {
        if (answered.refusal === 'not_pending') throw new ProblemError('not_pending');
        throw new ProblemError('not_found');
      }
      if (context) {
        await announce(context.senderId, 'request.updated', {
          request_id: requestId,
          status: 'declined',
        });
        for (const userId of [context.senderId, memberId]) {
          await announce(userId, 'conversation.closed', {
            conversation_id: answered.conversationId,
            reason: 'declined',
          });
        }
      }
    },
  };
};
export type DirectSpecs = ReturnType<typeof createDirectSpecs>;
