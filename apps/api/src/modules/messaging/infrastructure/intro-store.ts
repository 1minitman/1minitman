import {
  decideIntro,
  skipIntro,
  openIntro,
  sendIntroMessage,
  withMemberTx,
  type Database,
  type Tx,
} from '@1minitman/db';
import type { EntitlementResolver } from '@1minitman/entitlements';
import { sql } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { withTimeout } from '../../../platform/realtime';
import type { LiveNumber } from '../../../platform/settings';
import type { SignedMedia } from '../application/chat-ports';
import { messageSurface } from '../domain/send';
import type { SignChatMedia } from './chat-media';
import { mediaNotReady } from './media-readiness';
import type { Logger } from '../../../platform/logger';
import type { AbuseRuleEvaluator } from '../../member-identity';
import {
  configCount,
  configInt,
  decisionOpen,
  messageOpen,
  openRefusal,
  sideOf,
  textLength,
  type IntroState,
} from '../domain/intro';
import { defaultRedisCommandTimeout } from '../../../platform/redis-timeouts';

// `POST /v1/intros/{id}/open` and `/message` (MOD-08-API-03, P-0446, TRX-247; plan §4.3 rules 1–3,
// 13). Each runs in the member's transaction under the participant policies of TRX-243. Message
// bodies are the members' own: never logged, never in an error. Expiry is `intro.expire`'s.

/** `intro:presence:{session_id}:{user_id}`, 120 s (plan §3.3): the member has the intro open. */
export const INTRO_PRESENCE_SECONDS = 120;
export const introPresenceKey = (sessionId: string, userId: string) =>
  `intro:presence:${sessionId}:${userId}`;

/** The Redis commands presence needs (Bun's `RedisClient` has `send`). */
export interface PresenceRedis {
  send(command: string, args: string[]): Promise<unknown>;
}

export interface IntroPresence {
  /** Marks the member present for `INTRO_PRESENCE_SECONDS`. Throws when Redis cannot be reached. */
  mark(sessionId: string, userId: string): Promise<void>;
  /** Whether the member has the intro open now. Throws when Redis cannot be reached. */
  isPresent(sessionId: string, userId: string): Promise<boolean>;
}

/** P-1022 (TRX-798): each command has the live `vendors.redis.command_timeout_ms`. */
export const redisIntroPresence = (
  redis: PresenceRedis,
  timeoutMs: LiveNumber = defaultRedisCommandTimeout,
): IntroPresence => ({
  mark: async (sessionId, userId) => {
    await withTimeout(
      redis.send('SET', [
        introPresenceKey(sessionId, userId),
        '1',
        'EX',
        String(INTRO_PRESENCE_SECONDS),
      ]),
      timeoutMs,
      'intro presence write',
    );
  },
  isPresent: async (sessionId, userId) =>
    Number(
      await withTimeout(
        redis.send('EXISTS', [introPresenceKey(sessionId, userId)]),
        timeoutMs,
        'intro presence read',
      ),
    ) > 0,
});

/** A frame for one member's channel (the gateway's `publishToUser`). */
export type PublishToUser = (
  userId: string,
  frame: { type: string; data: Record<string, unknown> },
) => Promise<unknown>;

export type IntroMessageView = {
  id: string;
  intro_session_id: string;
  sender_id: string;
  kind: 'text' | 'voice';
  body: string | null;
  media_id: string | null;
  duration_ms: number | null;
  /** The voice note's short-lived read URL (P-0809): null for text, or until it can be signed. */
  url: string | null;
  url_expires_at: string | null;
  created_at: string;
};

export interface IntroSessionView {
  id: string;
  match_id: string;
  status: string;
  my_opened_at: string | null;
  other_opened_at: string | null;
  started_at: string | null;
  ends_at: string | null;
  duration_s: number;
  untimed: boolean;
  expires_at: string;
  decide_by: string | null;
  outcome: string | null;
  messages: IntroMessageView[];
}

export type IntroMessageInput =
  { kind: 'text'; body: string } | { kind: 'voice'; media_id: string };

export interface IntroService {
  open(memberId: string, sessionId: string): Promise<IntroSessionView>;
  message(
    memberId: string,
    sessionId: string,
    input: IntroMessageInput,
    locale: string,
  ): Promise<IntroMessageView>;
  decide(
    memberId: string,
    sessionId: string,
    decision: 'keep' | 'move_on',
  ): Promise<IntroDecisionView>;
  skip(memberId: string, sessionId: string): Promise<IntroSkipView>;
}

export type IntroSkipView = {
  outcome: 'skipped_to_chat';
  conversation_id: string;
  notice?: { key: 'chat.fair_use' };
};

export type IntroDecisionView = {
  outcome: 'waiting' | 'both_keep' | 'moved_on';
  conversation_id?: string;
  notice?: { key: 'chat.fair_use' };
};

export interface IntroServiceDeps {
  database: Database;
  entitlements: EntitlementResolver;
  abuse: AbuseRuleEvaluator;
  presence: IntroPresence;
  publish: PublishToUser;
  logger: Logger;
  /** Signs a voice note for a member of its session (`chat_media_variants()`, P-0809). */
  signMedia: SignChatMedia;
}

type SessionRow = {
  id: string;
  match_id: string;
  user_a: string;
  user_b: string;
  status: string;
  a_opened_at: string | null;
  b_opened_at: string | null;
  started_at: string | null;
  ends_at: string | null;
  duration_s: number;
  untimed: boolean;
  expires_at: string;
  decide_by: string | null;
  outcome: string | null;
};

const iso = (column: string) =>
  sql`to_char(${sql.identifier(column)} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

const SESSION = sql`id::text AS id, match_id::text AS match_id, user_a::text AS user_a,
  user_b::text AS user_b, status::text AS status, ${iso('a_opened_at')} AS a_opened_at,
  ${iso('b_opened_at')} AS b_opened_at, ${iso('started_at')} AS started_at,
  ${iso('ends_at')} AS ends_at, duration_s, untimed, ${iso('expires_at')} AS expires_at,
  ${iso('decide_by')} AS decide_by, outcome`;

const MESSAGE = sql`id::text AS id, intro_session_id::text AS intro_session_id,
  sender_id::text AS sender_id, kind::text AS kind, body, media_id::text AS media_id, duration_ms,
  ${iso('created_at')} AS created_at`;

const state = (row: SessionRow): IntroState => ({
  user_a: row.user_a,
  user_b: row.user_b,
  status: row.status,
  expires_at: new Date(row.expires_at),
  ends_at: row.ends_at ? new Date(row.ends_at) : null,
  untimed: row.untimed,
});

/**
 * P-1032 (TRX-808; coordinator ruling, 25 Dec 2026): a session settled `moved_on` reads, for every
 * member but the one who moved on (including one who chose Keep first), as an intro that expired
 * (status and outcome `expired`, as `intro.expire` leaves one), so nobody learns the other's choice
 * (rule 5). The mover still reads `moved_on`. Only what is shown is mapped; the stored session is
 * left as it is.
 */
const introForViewer = <T extends { status: string; outcome: string | null }>(
  row: T,
  viewerMovedOn: boolean,
): T =>
  row.status === 'decided' && row.outcome === 'moved_on' && !viewerMovedOn
    ? { ...row, status: 'expired', outcome: 'expired' }
    : row;

/** The `intro.decided` outcome a member is sent: `expired` for all but the mover (P-1032). */
const decidedOutcomeFor = <O extends string>(outcome: O, viewerMovedOn: boolean) =>
  outcome === 'moved_on' && !viewerMovedOn ? ('expired' as const) : outcome;

/** Whether the member's own decision on the session is Move on (`intro_decisions_own_read`). */
const movedOnSql = (memberId: string, session: ReturnType<typeof sql>) => sql`EXISTS (
  SELECT 1 FROM intro_decisions d
   WHERE d.intro_session_id = ${session} AND d.user_id = ${memberId}::uuid
     AND d.decision = 'move_on')`;

/**
 * The session if the member takes part in it; else 404 (non-participants never learn). A plain
 * read: members cannot lock or write intro_sessions (TRX-243); the definer functions lock. As the
 * member reads it (`introForViewer`).
 */
const readSession = async (tx: Tx, memberId: string, sessionId: string): Promise<SessionRow> => {
  const [row] = await tx.execute<SessionRow & { moved_on: boolean }>(sql`
    SELECT ${SESSION}, ${movedOnSql(memberId, sql`intro_sessions.id`)} AS moved_on
      FROM intro_sessions
     WHERE id = ${sessionId}::uuid AND ${memberId}::uuid IN (user_a, user_b)`);
  if (!row) throw new ProblemError('not_found');
  const { moved_on: movedOn, ...session } = row;
  return introForViewer(session, movedOn);
};

/** A voice note's URL as the member reads it; null for text or when it is not signed. */
const withUrl = <T extends { media_id: string | null }>(
  message: T,
  urls: ReadonlyMap<string, SignedMedia>,
) => {
  const signed = message.media_id ? urls.get(message.media_id) : undefined;
  return { ...message, url: signed?.url ?? null, url_expires_at: signed?.expiresAt ?? null };
};

const view = async (
  tx: Tx,
  memberId: string,
  row: SessionRow,
  signMedia: SignChatMedia,
): Promise<IntroSessionView> => {
  const stored = await tx.execute<Omit<IntroMessageView, 'url' | 'url_expires_at'>>(sql`
    SELECT ${MESSAGE} FROM intro_messages WHERE intro_session_id = ${row.id}::uuid
     ORDER BY created_at, id`);
  const urls = await signMedia(
    tx,
    memberId,
    stored.flatMap((m) => (m.media_id ? [m.media_id] : [])),
  );
  const messages = stored.map((m) => withUrl(m, urls));
  const mine = sideOf(row, memberId) === 'a';
  return {
    id: row.id,
    match_id: row.match_id,
    status: row.status,
    my_opened_at: mine ? row.a_opened_at : row.b_opened_at,
    other_opened_at: mine ? row.b_opened_at : row.a_opened_at,
    started_at: row.started_at,
    ends_at: row.ends_at,
    duration_s: row.duration_s,
    untimed: row.untimed,
    expires_at: row.expires_at,
    decide_by: row.decide_by,
    outcome: row.outcome,
    messages: [...messages],
  };
};

const config = async (tx: Tx, keys: readonly string[]): Promise<Map<string, unknown>> => {
  const rows = await tx.execute<{ key: string; value: unknown }>(sql`
    SELECT key, value FROM remote_config WHERE key = ANY(${`{${keys.join(',')}}`}::text[])`);
  return new Map(rows.map((r) => [r.key, r.value]));
};

/**
 * P-1396: everything the send checks before the abuse check, with nothing written: the session is
 * live, the pair neither blocked nor ended (rule 20), and the text or voice note fits. Returns the
 * session, the text the abuse check reads (the body, or the voice note's transcript) and the voice
 * note. Run twice: once before the abuse check and again, in the sending transaction, after it.
 */
const readyToSend = async (
  tx: Tx,
  memberId: string,
  sessionId: string,
  input: Parameters<IntroService['message']>[2],
): Promise<{
  row: SessionRow;
  text: string;
  voice: { media_id: string; duration_ms: number } | null;
}> => {
  const row = await readSession(tx, memberId, sessionId);
  if (!messageOpen(state(row), new Date())) throw new ProblemError('conversation_not_live');
  // Rule 20: nothing goes to a member who blocked the sender or was blocked by them, nor once
  // the match has ended; a block reads exactly as an ended match (coordinator).
  const [pair] = await tx.execute<{ blocked: boolean; active: boolean }>(sql`
    SELECT is_blocked_pair(${row.user_a}::uuid, ${row.user_b}::uuid) AS blocked,
           EXISTS (SELECT 1 FROM matches WHERE id = ${row.match_id}::uuid AND status = 'active')
             AS active`);
  if (pair?.blocked || !pair?.active) throw new ProblemError('conversation_not_live');
  const settings = await config(tx, ['intro.text_max_chars', 'intro.voice_max_seconds']);
  if (input.kind === 'text') {
    if (textLength(input.body) > configInt(settings.get('intro.text_max_chars'), 280)) {
      throw new ProblemError('validation', {
        errors: [{ path: 'body', code: 'too_long', message: 'The intro message is too long.' }],
      });
    }
    // GAP-MOD08-21: the intro message is checked as an early-chat message (rule 14).
    return { row, text: input.body, voice: null };
  }
  // P-0862 (GAP-MOD08-67): a voice note still on its way (processing, moderation pending
  // or flagged, no transcript yet) is 409 media_not_ready; the 422s below stay for one
  // that is not the member's, not a voice intro, or rejected.
  if (await mediaNotReady(tx, memberId, [input.media_id], ['voice_intro'])) {
    throw new ProblemError('media_not_ready');
  }
  // Only a processed, moderated recording of the member's own reaches the other member.
  const [media] = await tx.execute<{
    duration_ms: number | null;
    transcript: string | null;
  }>(sql`
    SELECT duration_ms, transcript FROM media_assets
     WHERE id = ${input.media_id}::uuid AND user_id = ${memberId}::uuid
       AND kind = 'voice_intro' AND status = 'active' AND deleted_at IS NULL
       -- P-0862: approved only, as send_message() asks of a chat attachment; an active
       -- recording whose moderation rejected it was accepted before (send_intro_message
       -- checks ownership and kind only).
       AND moderation_status = 'approved'`);
  if (!media || media.duration_ms === null) {
    throw new ProblemError('validation', {
      errors: [
        {
          path: 'media_id',
          code: 'invalid_format',
          message: 'No finished voice note with this id.',
        },
      ],
    });
  }
  if (media.duration_ms > configInt(settings.get('intro.voice_max_seconds'), 20) * 1000) {
    throw new ProblemError('validation', {
      errors: [{ path: 'media_id', code: 'too_long', message: 'The voice note is too long.' }],
    });
  }
  // P-0804: checked by its transcript as intro text is (rule 14, message_early), at every
  // send. Past the readiness check a missing transcript cannot happen; kept as a guard.
  if (media.transcript === null) {
    throw new ProblemError('validation', {
      errors: [
        {
          path: 'media_id',
          code: 'invalid_format',
          message: 'This voice note cannot be sent yet.',
        },
      ],
    });
  }
  return {
    row,
    text: media.transcript,
    voice: { media_id: input.media_id, duration_ms: media.duration_ms },
  };
};

export const createIntroService = (deps: IntroServiceDeps): IntroService => {
  /** Rule 7's gate: the 1-Minute Intro (`intro.one_minute`, Black Badge and up). */
  const requireIntro = async (memberId: string) => {
    const resolved = await deps.entitlements.resolve(memberId);
    if (resolved?.entitlements['intro.one_minute'] !== true) {
      throw new ProblemError('entitlement', { entitlement: 'intro.one_minute', upsell: 'B0' });
    }
  };

  /** Frames go out after the commit, best effort: clients also read the state on open. */
  const send = async (
    frames: { userId: string; type: string; data: Record<string, unknown> }[],
  ) => {
    for (const { userId, type, data } of frames) {
      try {
        await deps.publish(userId, { type, data });
      } catch (error) {
        deps.logger.warn('intro frame not published', {
          type,
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
    }
  };

  return {
    open: async (memberId, sessionId) => {
      await requireIntro(memberId);
      const now = new Date();
      // Who is on the other side, and whether the intro may open (a plain read; the writes are
      // `open_intro()`'s, since members write nothing in intro_sessions, TRX-243).
      const before = await withMemberTx(deps.database, memberId, async (tx) => {
        const row = await readSession(tx, memberId, sessionId);
        const refusal = openRefusal(state(row), now);
        if (refusal) throw new ProblemError(refusal);
        // Rule 13: a member restricted from new threads cannot open one.
        const [restricted] = await tx.execute<{ yes: boolean }>(sql`
          SELECT EXISTS (
            SELECT 1 FROM account_restrictions
             WHERE user_id = ${memberId}::uuid AND lifted_at IS NULL AND starts_at <= now()
               AND (ends_at IS NULL OR ends_at > now()) AND 'new_conversations' = ANY(scope)
          ) AS yes`);
        if (restricted?.yes) throw new ProblemError('restricted');
        return row;
      });
      const other = sideOf(before, memberId) === 'a' ? before.user_b : before.user_a;
      // Rule 2: the timer starts only when both have the intro open (presence).
      let otherPresent: boolean;
      try {
        await deps.presence.mark(sessionId, memberId);
        otherPresent = await deps.presence.isPresent(sessionId, other);
      } catch (error) {
        // Presence unreachable (coordinator, 12 Dec 2026): the other having opened is taken as
        // presence; `open_intro()` still requires both opened times.
        otherPresent = true;
        deps.logger.warn('intro presence unavailable, both opened taken as present', {
          error: error instanceof Error ? error.name : 'unknown',
        });
      }
      const result = await withMemberTx(deps.database, memberId, async (tx) => {
        const opened = await openIntro(tx, { sessionId, userId: memberId, otherPresent });
        if (!opened.ok) {
          // A block reads exactly as an ended match (coordinator): nobody learns they were blocked.
          throw new ProblemError(
            opened.refusal === 'not_participant'
              ? 'not_found'
              : opened.refusal === 'blocked' || opened.refusal === 'match_ended'
                ? 'expired'
                : opened.refusal,
          );
        }
        const row = await readSession(tx, memberId, sessionId);
        return { opened, row, view: await view(tx, memberId, row, deps.signMedia) };
      });
      const { row } = result;
      const frames: { userId: string; type: string; data: Record<string, unknown> }[] = [];
      if (result.opened.firstOpen) {
        frames.push({
          userId: other,
          type: 'intro.opened',
          data: {
            intro_session_id: row.id,
            match_id: row.match_id,
            user_id: memberId,
            opened_at: result.view.my_opened_at,
          },
        });
      }
      if (result.opened.started) {
        for (const userId of [row.user_a, row.user_b]) {
          frames.push({
            userId,
            type: 'intro.started',
            data: {
              intro_session_id: row.id,
              match_id: row.match_id,
              started_at: row.started_at,
              ends_at: row.ends_at,
              duration_s: row.duration_s,
              untimed: row.untimed,
            },
          });
        }
      }
      await send(frames);
      return result.view;
    },

    message: async (memberId, sessionId, input, locale) => {
      await requireIntro(memberId);
      // P-1396 (TRX-1171; coordinator, 1 Jan 2027): the abuse check reads its rules and writes its
      // hits on other connections of the pool and counts velocity in Redis, so it runs with no
      // transaction open. The first transaction only checks (it writes nothing); the second checks
      // again under the send's own lock and sends with the check's verdict. A block refuses the
      // message before the second opens; `flag` and `auto_restrict` record a hit only, as before.
      const ready = await withMemberTx(deps.database, memberId, (tx) =>
        readyToSend(tx, memberId, sessionId, input),
      );
      const check = await deps.abuse.evaluate({
        surface: messageSurface({ intro: true }),
        text: ready.text,
        locale,
        userId: memberId,
        subjectRef: ready.row.id,
      });
      if (check.blocked) throw new ProblemError('safety_filter');
      // A `warn_receiver` rule stores it marked, so the receiver can be warned (rule 14).
      const verdict: 'clean' | 'warned' = check.matches.some((m) => m.action === 'warn_receiver')
        ? 'warned'
        : 'clean';
      const result = await withMemberTx(deps.database, memberId, async (tx) => {
        const again = await readyToSend(tx, memberId, sessionId, input);
        // What was checked is what is sent: a voice note's transcript cannot change in between.
        if (again.text !== ready.text) throw new ProblemError('media_not_ready');
        const { row, voice } = again;
        // `send_intro_message()` (TRX-250) re-checks live state and media ownership under a lock
        // and sets the retention and the kept flag itself; members cannot write those columns.
        const sent = await sendIntroMessage(tx, {
          sessionId: row.id,
          senderId: memberId,
          kind: input.kind,
          body: input.kind === 'text' ? input.body : null,
          mediaId: voice?.media_id ?? null,
          durationMs: voice?.duration_ms ?? null,
          safetyVerdict: verdict,
        });
        if (!sent.ok) {
          switch (sent.refusal) {
            case 'not_participant':
              throw new ProblemError('not_found');
            case 'not_live':
              throw new ProblemError('conversation_not_live');
            case 'already_sent':
              throw new ProblemError('already_sent');
            case 'media_not_owned':
              throw new ProblemError('validation', {
                errors: [
                  {
                    path: 'media_id',
                    code: 'invalid_format',
                    message: 'No finished voice note with this id.',
                  },
                ],
              });
          }
        }
        const m = sent.message;
        const urls = await deps.signMedia(tx, memberId, m.mediaId ? [m.mediaId] : []);
        return {
          other: row.user_a === memberId ? row.user_b : row.user_a,
          view: withUrl(
            {
              id: m.id,
              intro_session_id: m.introSessionId,
              sender_id: m.senderId,
              kind: m.kind as IntroMessageView['kind'],
              body: m.body,
              media_id: m.mediaId,
              duration_ms: m.durationMs,
              created_at: new Date(m.createdAt).toISOString(),
            },
            urls,
          ),
        };
      });
      // P-1234 (TRX-1008; GAP-MOD08-19, coordinator 29 Dec 2026): the other member is told a
      // message arrived, by id only (no text, as the support events); their client reads the
      // session again.
      await send([
        {
          userId: result.other,
          type: 'intro.message',
          data: { intro_session_id: result.view.intro_session_id },
        },
      ]);
      return result.view;
    },

    decide: async (memberId, sessionId, decision) => {
      const result = await withMemberTx(deps.database, memberId, async (tx) => {
        const row = await readSession(tx, memberId, sessionId);
        // A block or an ended match reads as an intro that is no longer there (coordinator).
        const [pair] = await tx.execute<{ blocked: boolean; active: boolean; sent: number }>(sql`
          SELECT is_blocked_pair(${row.user_a}::uuid, ${row.user_b}::uuid) AS blocked,
                 EXISTS (SELECT 1 FROM matches WHERE id = ${row.match_id}::uuid AND status = 'active')
                   AS active,
                 (SELECT count(*)::int FROM intro_messages WHERE intro_session_id = ${row.id}::uuid)
                   AS sent`);
        const lapsed = row.decide_by !== null && Date.parse(row.decide_by) <= Date.now();
        if (
          row.status === 'expired' ||
          pair?.blocked ||
          (row.status !== 'decided' && (!pair?.active || lapsed))
        ) {
          throw new ProblemError('not_found');
        }
        if (!decisionOpen(state(row), new Date(), (pair?.sent ?? 0) >= 2)) {
          throw new ProblemError('intro_not_ended');
        }
        const decided = await decideIntro(tx, { sessionId: row.id, userId: memberId, decision });
        if (!decided.ok) throw new ProblemError('not_found');
        const outcome = decided.outcome;
        // P-1032: settled `moved_on` by the other member meanwhile (their Move on came between the
        // read above and this call): answered as after an expiry, and nothing is sent.
        if (outcome === 'moved_on') {
          const [own] = await tx.execute<{ moved_on: boolean }>(
            sql`SELECT ${movedOnSql(memberId, sql`${row.id}::uuid`)} AS moved_on`,
          );
          if (own?.moved_on !== true) throw new ProblemError('not_found');
        }
        if (outcome !== 'waiting' && outcome !== 'both_keep' && outcome !== 'moved_on') {
          // Expired or skipped meanwhile: no decision to report here.
          throw new ProblemError('not_found');
        }
        let conversationId: string | undefined;
        let joinedToday = 0;
        if (outcome === 'both_keep') {
          const [conv] = await tx.execute<{ id: string; joined: number }>(sql`
            SELECT c.id::text AS id,
                   (SELECT count(*)::int FROM conversation_participants cp
                     WHERE cp.user_id = ${memberId}::uuid
                       AND cp.joined_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')
                     AS joined
              FROM conversations c WHERE c.intro_session_id = ${row.id}::uuid`);
          conversationId = conv?.id;
          joinedToday = conv?.joined ?? 0;
        }
        const cap = configCount(
          (await config(tx, ['chat.gold_new_conversations_daily_soft_cap'])).get(
            'chat.gold_new_conversations_daily_soft_cap',
          ),
          100,
        );
        return { row, outcome, conversationId, joinedToday, cap };
      });
      const { row, outcome, conversationId } = result;
      // Decisions are blind: nothing is sent while one member is still to choose.
      if (outcome !== 'waiting') {
        // P-1032 (TRX-808): only the mover (the caller here, see above) is sent `moved_on`; the
        // other member is sent what an expiry sends.
        await send(
          [row.user_a, row.user_b].map((userId) => ({
            userId,
            type: 'intro.decided',
            data: {
              intro_session_id: row.id,
              match_id: row.match_id,
              outcome: decidedOutcomeFor(outcome, userId === memberId),
              ...(conversationId ? { conversation_id: conversationId } : {}),
            },
          })),
        );
      }
      if (outcome !== 'both_keep') return { outcome };
      const resolved = await deps.entitlements.resolve(memberId);
      // Rule 7: a member without `chat.full` keeps the intro (saved) and is offered Premium to chat.
      if (resolved?.entitlements['chat.full'] !== true) {
        throw new ProblemError('entitlement', { entitlement: 'chat.full', upsell: 'D15' });
      }
      // TRX-001: Gold's fair-use notice past the day's soft cap of new conversations (UTC day).
      const unlimited = resolved.entitlements['chat.open_conversations'] === null;
      return {
        outcome,
        ...(conversationId ? { conversation_id: conversationId } : {}),
        ...(unlimited && result.joinedToday > result.cap
          ? { notice: { key: 'chat.fair_use' as const } }
          : {}),
      };
    },

    skip: async (memberId, sessionId) => {
      const resolved = await deps.entitlements.resolve(memberId);
      // Rule 10: skipping needs `chat.skip_intro` (Premium and Gold).
      if (resolved?.entitlements['chat.skip_intro'] !== true) {
        throw new ProblemError('entitlement', { entitlement: 'chat.skip_intro', upsell: 'D15' });
      }
      const limit = resolved.entitlements['chat.open_conversations'];
      const slotLimit = typeof limit === 'number' ? limit : null;
      const result = await withMemberTx(deps.database, memberId, async (tx) => {
        const row = await readSession(tx, memberId, sessionId);
        // An expired intro, or one that reads as expired to this member (P-1032), is not there.
        if (row.status === 'expired') throw new ProblemError('not_found');
        const skipped = await skipIntro(tx, { sessionId: row.id, userId: memberId, slotLimit });
        if (!skipped.ok) {
          switch (skipped.refusal) {
            case 'already_decided':
              throw new ProblemError('already_decided');
            case 'conversation_limit':
              throw new ProblemError('conversation_limit', { upsell: 'D15' });
            default:
              // A block or an ended match reads as an intro that is no longer there (coordinator).
              throw new ProblemError('not_found');
          }
        }
        const [joined] = await tx.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM conversation_participants
           WHERE user_id = ${memberId}::uuid
             AND joined_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`);
        const cap = configCount(
          (await config(tx, ['chat.gold_new_conversations_daily_soft_cap'])).get(
            'chat.gold_new_conversations_daily_soft_cap',
          ),
          100,
        );
        return { row, conversationId: skipped.conversationId, joinedToday: joined?.n ?? 0, cap };
      });
      const { row, conversationId } = result;
      await send(
        [row.user_a, row.user_b].map((userId) => ({
          userId,
          type: 'intro.decided',
          data: {
            intro_session_id: row.id,
            match_id: row.match_id,
            outcome: 'skipped_to_chat',
            conversation_id: conversationId,
          },
        })),
      );
      // TRX-001: Gold's fair-use notice past the day's soft cap of new conversations (UTC day).
      return {
        outcome: 'skipped_to_chat' as const,
        conversation_id: conversationId,
        ...(limit === null && result.joinedToday > result.cap
          ? { notice: { key: 'chat.fair_use' as const } }
          : {}),
      };
    },
  };
};
