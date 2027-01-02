import type { Database } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';

// The member data export manifest (MOD-16-WRK-01, P-0691; MOD-16 rule 12; 1MM-DB-06 §8 rule 1:
// the export runs as the worker and bypasses row-level security, so this manifest, not a policy,
// decides what is included). MOD-16 owns it; every module adds its rows here (ruling R23).
//
// PENDING the owner and the lawyer review (OD-10, GAP-MOD16-41): the layout and the redaction
// below are a proposal (coordinator rulings, 18 Dec 2026), not yet signed off for production.
//
// What is in: the member's own data in five files (profile, photos, matches, messages, payments)
// and a README. Under the right of access the member's own data is included unless it is
// security-sensitive (credential, hash, fraud, risk or moderation signal, biometric, vendor
// reference, fee) or it reveals another person. Another member appears only as a pseudonym that
// is stable within one archive ("person-1"); their messages to the member are included as
// received; who liked the member is a count only (a counsel item). Every column is named: a new
// column is never exported by accident.

/** A per-archive pseudonym for every other member the export mentions. */
export class Pseudonyms {
  private readonly names = new Map<string, string>();
  of(userId: string | null): string | null {
    if (userId === null) return null;
    let name = this.names.get(userId);
    if (!name) {
      name = `person-${this.names.size + 1}`;
      this.names.set(userId, name);
    }
    return name;
  }
  get count() {
    return this.names.size;
  }
}

type Row = Record<string, unknown>;

const rows = async (database: Database, query: SQL): Promise<Row[]> =>
  [...((await database.db.execute(query)) as unknown as Row[])].map((row) => ({ ...row }));

const one = async (database: Database, query: SQL): Promise<Row | null> =>
  (await rows(database, query))[0] ?? null;

/** `profile.json`: the account, phone numbers, devices, profile, answers, prompts, preferences. */
export const readProfile = async (database: Database, memberId: string) => ({
  account: await one(
    database,
    sql`SELECT id::text AS id, email, email_verified_at, first_name, last_name, status, role, plan,
               is_verified, verified_at, signup_path, onboarding_step, onboarding_completed_at,
               locale, country, last_active_at, deletion_scheduled_for, created_at, updated_at
          FROM users WHERE id = ${memberId}::uuid`,
  ),
  phone_numbers: await rows(
    database,
    sql`SELECT e164, country, number_type, verified_at, verified_channel, sign_in_enabled,
               released_at, created_at
          FROM phone_numbers WHERE user_id = ${memberId}::uuid ORDER BY created_at`,
  ),
  devices: await rows(
    database,
    sql`SELECT platform, model, os_version, app_version, trusted_at, first_seen_at, last_seen_at,
               host(last_ip) AS last_ip, last_city, revoked_at
          FROM devices WHERE user_id = ${memberId}::uuid ORDER BY first_seen_at`,
  ),
  profile: await one(
    database,
    sql`SELECT nickname, nickname_changed_at, birth_date, gender, interested_in, intention, bio,
               height_cm, relationship_history, job_title, employer, show_employer, industry_id,
               city_id, city_name, country, timezone, presence_pref, status_note,
               status_note_expires_at, spotlight_opt_out, show_distance, location_precise_ok,
               incognito, paused_at, premium_sections_done,
               CASE WHEN location IS NULL THEN NULL
                    ELSE json_build_object('latitude', ST_Y(location::geometry),
                                           'longitude', ST_X(location::geometry)) END AS location,
               created_at, updated_at
          FROM profiles WHERE user_id = ${memberId}::uuid`,
  ),
  answers: await rows(
    database,
    sql`SELECT pa.set_key AS question, o.key AS answer, pa.created_at
          FROM profile_answers pa JOIN options o ON o.id = pa.option_id
         WHERE pa.user_id = ${memberId}::uuid ORDER BY pa.set_key, o.sort`,
  ),
  languages: await rows(
    database,
    sql`SELECT language_code, position FROM profile_languages
         WHERE user_id = ${memberId}::uuid ORDER BY position`,
  ),
  vibes: await rows(
    database,
    sql`SELECT vibe_tag_id, position, created_at FROM profile_vibes
         WHERE user_id = ${memberId}::uuid ORDER BY position`,
  ),
  prompts: await rows(
    database,
    sql`SELECT a.id::text AS id, p.key AS prompt, a.position, a.kind, a.text_answer,
               a.media_id::text AS media_id, a.voice_duration_ms, a.transcript, a.removed_at,
               a.created_at, a.updated_at
          FROM prompt_answers a JOIN prompts p ON p.id = a.prompt_id
         WHERE a.user_id = ${memberId}::uuid ORDER BY a.position, a.created_at`,
  ),
  preferences: await one(
    database,
    sql`SELECT show_me, age_min, age_max, max_distance_km, intentions, verified_only,
               active_this_week, include_international, open_to_long_distance, open_to_relocating,
               open_when_travelling, likes_sort, likes_kinds, updated_at
          FROM partner_preferences WHERE user_id = ${memberId}::uuid`,
  ),
  preference_answers: await rows(
    database,
    sql`SELECT ppo.set_key AS question, o.key AS answer
          FROM partner_preference_options ppo JOIN options o ON o.id = ppo.option_id
         WHERE ppo.user_id = ${memberId}::uuid ORDER BY ppo.set_key, o.sort`,
  ),
  preference_sections: await rows(
    database,
    sql`SELECT set_key, is_dealbreaker, updated_at FROM partner_preference_sections
         WHERE user_id = ${memberId}::uuid ORDER BY set_key`,
  ),
  international_countries: await rows(
    database,
    sql`SELECT country, position, added_at FROM international_countries
         WHERE user_id = ${memberId}::uuid ORDER BY position`,
  ),
  // P-0832 (GAP-MOD11-62): the announcements the member dismissed, by id and time (migration 0031).
  announcement_dismissals: await rows(
    database,
    sql`SELECT announcement_id::text AS announcement_id, dismissed_at FROM announcement_dismissals
         WHERE user_id = ${memberId}::uuid ORDER BY dismissed_at, announcement_id`,
  ),
});

/** The member's profile photos: metadata for `photos.json`, and each file's object key. */
export const readPhotos = async (database: Database, memberId: string) => {
  const found = await rows(
    database,
    sql`SELECT m.id::text AS id, m.mime_type, m.bytes, m.width, m.height, m.alt_text,
               m.created_at, pm.position, pm.is_main, pm.hidden_until,
               CASE WHEN pm.hidden_reason = 'moderation' THEN NULL ELSE pm.hidden_reason END
                 AS hidden_reason,
               m.variants -> 'review' ->> 'key' AS review_key,
               m.variants -> 'review' ->> 'mime' AS review_mime
          FROM profile_media pm JOIN media_assets m ON m.id = pm.media_id
         WHERE pm.user_id = ${memberId}::uuid AND pm.kind = 'photo' AND m.kind = 'photo'
           AND m.deleted_at IS NULL AND m.status IN ('active', 'hidden')
         ORDER BY pm.position, m.created_at`,
  );
  // P-1055 (TRX-831): the photo in the archive is its clean `review` rendition in `variants`, the
  // copy the member's matches see (metadata stripped by `media.process`). A member photo is never
  // written to `originals`, so reading there failed every export with `photo_missing`.
  return found.map(({ review_key, review_mime, ...row }) => {
    const meta = { ...row, ...(typeof review_mime === 'string' ? { mime_type: review_mime } : {}) };
    return {
      meta: { ...meta, file: photoFileName(meta) },
      variantKey: typeof review_key === 'string' ? review_key : null,
    };
  });
};

const EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/heic': 'heic',
};

/** `photos/1-<id>.jpg`: the position (from 1), then the asset id (never the object key). */
export const photoFileName = (meta: Row) =>
  `photos/${Number(meta['position'])}-${String(meta['id'])}.${
    EXTENSIONS[String(meta['mime_type'])] ?? 'bin'
  }`;

/** `matches.json`: matches, the member's own reactions, a count of who liked them, intros. */
export const readMatches = async (database: Database, memberId: string, people: Pseudonyms) => {
  const matches = await rows(
    database,
    // A block is never told to the member blocked (MOD-09 rule 12; messaging/domain/close.ts):
    // for anyone but the blocker, a block reads as an unmatch.
    sql`SELECT id::text AS id, kind,
               CASE WHEN status = 'blocked' AND ended_by IS DISTINCT FROM ${memberId}::uuid
                    THEN 'unmatched' ELSE status::text END AS status,
               created_at, intro_expires_at, ended_at,
               CASE WHEN ended_reason = 'block' AND ended_by IS DISTINCT FROM ${memberId}::uuid
                    THEN 'unmatch' ELSE ended_reason END AS ended_reason,
               user_a::text AS user_a, user_b::text AS user_b,
               completed_by::text AS completed_by, ended_by::text AS ended_by,
               CASE WHEN user_a = ${memberId}::uuid THEN seen_by_a_at ELSE seen_by_b_at END
                 AS seen_at
          FROM matches WHERE user_a = ${memberId}::uuid OR user_b = ${memberId}::uuid
         ORDER BY created_at, id`,
  );
  const who = (id: unknown) =>
    id === null ? null : id === memberId ? 'me' : people.of(String(id));
  const reactions = await rows(
    database,
    sql`SELECT target_id::text AS target_id, kind, surface, pass_count, undone_at, undone_via,
               created_at
          FROM reactions WHERE actor_id = ${memberId}::uuid ORDER BY created_at, id`,
  );
  const liked = await one(
    database,
    sql`SELECT count(*)::int AS n FROM reactions
         WHERE target_id = ${memberId}::uuid AND kind <> 'pass' AND undone_at IS NULL`,
  );
  const intros = await rows(
    database,
    sql`SELECT im.sender_id::text AS sender_id, im.kind, im.body, im.duration_ms, im.transcript,
               im.created_at
          FROM intro_messages im JOIN intro_sessions s ON s.id = im.intro_session_id
         WHERE s.user_a = ${memberId}::uuid OR s.user_b = ${memberId}::uuid
         ORDER BY im.created_at`,
  );
  return {
    matches: matches.map(({ user_a, user_b, completed_by, ended_by, ...m }) => ({
      ...m,
      with: who(user_a === memberId ? user_b : user_a),
      completed_by: who(completed_by),
      ended_by: who(ended_by),
    })),
    reactions_given: reactions.map(({ target_id, ...r }) => ({ ...r, target: who(target_id) })),
    liked_you_count: Number(liked?.['n'] ?? 0),
    intro_messages: intros.map(({ sender_id, ...m }) => ({ ...m, sender: who(sender_id) })),
  };
};

/** `messages.json`: each conversation with its messages, sent and received; own group posts. */
export const readMessages = async (database: Database, memberId: string, people: Pseudonyms) => {
  const who = (id: unknown) =>
    id === null ? null : id === memberId ? 'me' : people.of(String(id));
  const conversations = await rows(
    database,
    // As for matches: `blocked` only for the member who blocked; the member blocked reads
    // `unmatched`, as the app tells them (messaging/domain/close.ts, MOD-09 rule 12).
    sql`SELECT c.id::text AS id, c.kind, c.match_id::text AS match_id, c.state, c.opened_via,
               c.closed_at,
               CASE WHEN c.closed_reason = 'blocked' AND NOT EXISTS (
                      SELECT 1 FROM blocks b
                       WHERE b.blocker_id = ${memberId}::uuid
                         AND b.blocked_id = CASE WHEN c.user_a = ${memberId}::uuid THEN c.user_b
                                                 ELSE c.user_a END)
                    THEN 'unmatched' ELSE c.closed_reason END AS closed_reason,
               c.created_at, c.last_message_at,
               c.user_a::text AS user_a, c.user_b::text AS user_b,
               p.muted_until, p.archived_at, p.hidden_at, p.last_read_at, p.send_read_receipts,
               p.read_only_reason, p.joined_at
          FROM conversations c
          LEFT JOIN conversation_participants p
            ON p.conversation_id = c.id AND p.user_id = ${memberId}::uuid
         WHERE c.user_a = ${memberId}::uuid OR c.user_b = ${memberId}::uuid OR p.user_id IS NOT NULL
         ORDER BY c.created_at, c.id`,
  );
  const out = [];
  for (const { user_a, user_b, ...c } of conversations) {
    const messages = await rows(
      database,
      sql`SELECT id::text AS id, created_at, sender_id::text AS sender_id, kind,
                 CASE WHEN deleted_at IS NULL THEN body END AS body,
                 reply_to_id::text AS reply_to_id, effect_key, meetup_id::text AS meetup_id,
                 edited_at, deleted_at IS NOT NULL AS deleted
            FROM messages WHERE conversation_id = ${String(c['id'])}::uuid
           ORDER BY created_at, id`,
    );
    out.push({
      ...c,
      with: who(user_a === memberId ? user_b : user_a),
      messages: messages.map(({ sender_id, ...m }) => ({ ...m, sender: who(sender_id) })),
    });
  }
  const groupPosts = await rows(
    database,
    sql`SELECT id::text AS id, group_id::text AS group_id, created_at, kind,
               CASE WHEN deleted_at IS NULL THEN body END AS body,
               reply_to_id::text AS reply_to_id, is_pinned
          FROM group_messages WHERE sender_id = ${memberId}::uuid ORDER BY created_at, id`,
  );
  return { conversations: out, group_posts: groupPosts };
};

/** `payments.json`: the member's billing rows, the columns the member API may read, plus their own device and IP country. */
export const readPayments = async (database: Database, memberId: string) => ({
  subscriptions: await rows(
    database,
    sql`SELECT id::text AS id, plan_code, price_id, provider, environment, status,
               current_period_start, current_period_end, trial_start, trial_end,
               cancel_at_period_end, cancelled_at, cancel_reason, cancel_reasons, grace_ends_at,
               scheduled_plan_code, scheduled_change_at, paused_at, paused_reason, lapsed_at,
               latest_event_at, created_at, updated_at
          FROM subscriptions WHERE user_id = ${memberId}::uuid ORDER BY created_at`,
  ),
  subscription_events: await rows(
    database,
    sql`SELECT e.subscription_id::text AS subscription_id, e.event, e.from_plan, e.to_plan,
               e.occurred_at, e.created_at
          FROM subscription_events e JOIN subscriptions s ON s.id = e.subscription_id
         WHERE s.user_id = ${memberId}::uuid ORDER BY e.occurred_at`,
  ),
  transactions: await rows(
    database,
    sql`SELECT id::text AS id, subscription_id::text AS subscription_id, product_id, price_id,
               provider, kind, status, amount_usd_cents, proration_credit_usd_cents,
               tax_usd_cents, charged_amount_minor, charged_currency, settlement_asset,
               crypto_network, payment_method, card_brand, card_last4, three_ds_required,
               three_ds_result, failure_code, device_id::text AS device_id, ip_country,
               occurred_at, created_at, environment
          FROM transactions WHERE user_id = ${memberId}::uuid ORDER BY occurred_at`,
  ),
  invoices: await rows(
    database,
    sql`SELECT id::text AS id, transaction_id::text AS transaction_id, number, seller_name,
               seller_reg_no, seller_address, line_description, subtotal_usd_cents,
               credit_usd_cents, total_usd_cents, billed_via, issued_at
          FROM invoices WHERE user_id = ${memberId}::uuid ORDER BY issued_at`,
  ),
  payment_methods: await rows(
    database,
    sql`SELECT provider, method, card_brand, card_last4, exp_month, exp_year, is_default,
               created_at, updated_at, removed_at
          FROM payment_methods WHERE user_id = ${memberId}::uuid ORDER BY created_at`,
  ),
  trials: await rows(
    database,
    sql`SELECT plan_code, provider, subscription_id::text AS subscription_id, started_at, ends_at,
               reminder_sent_at, converted_at, cancelled_at
          FROM trials WHERE user_id = ${memberId}::uuid ORDER BY started_at`,
  ),
});

/** `README.txt`: what each file holds, the export time, and what is left out and why. */
export const readme = (at: Date, people: number) => `Your 1minitman data

This archive was made on ${at.toISOString()} at your request.

profile.json   Your account, phone numbers, devices, profile, answers, prompts and preferences.
photos/        Your profile photos, as you uploaded them (cleaned of metadata).
photos.json    Information about each photo.
matches.json   Your matches, the likes and passes you gave, how many people liked you, and intro messages.
messages.json  Your conversations, with the messages you sent and received, and your group posts.
payments.json  Your subscriptions, payments, invoices, payment methods and trials.

Other members appear as person-1, person-2 and so on (${people} in this archive), never by name or
account. Security information (passwords, hashes, fraud and moderation signals, face data and
payment provider references) is not included.
`;
