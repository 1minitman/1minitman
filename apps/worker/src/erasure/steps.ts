import { createHash } from 'node:crypto';
import { requestWebBillingHandoff, type Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ERASURE_MANIFEST, type ErasureManifestRow } from './manifest';

// The erasure steps (MOD-16-WRK-02 part two, P-0697; TRX-474; 1MM-DB-06 §6.3–§6.4): what
// `erasure.run` does to one member's rows, in one transaction, after their objects have gone.
// The plain deletes are read from the manifest: every `delete` row that is not "covered" by another
// row's delete is `DELETE FROM <table> WHERE <column> = member` for each of its columns, unless a
// named step below handles the table. Every other row (keep, anonymise, detach, transfer, and the
// deletes with conditions) has a named step; erasure-steps.test.ts holds every row to one of the two.

const rowsOf = async <T>(tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as T[];

/** A manifest row's delete is done by another row ("covered by the delete above"). */
export const isCovered = (row: ErasureManifestRow) => row.note.startsWith('(covered');

/**
 * Tables a named step handles, with the step. A `keep` row whose data stays as it is names
 * `kept` (nothing to do: the row stays on the tombstone, as the manifest says).
 */
export const NAMED_STEP_TABLES: Readonly<Record<string, string>> = {
  users: 'tombstone',
  account_deletions: 'finish',
  entitlement_grants: 'entitlements',
  role_history: 'entitlements',
  subscriptions: 'billing',
  transactions: 'billing',
  billing_customers: 'kept',
  invoices: 'kept',
  trials: 'kept',
  billing_credits: 'kept',
  conversations: 'conversations',
  messages: 'conversations',
  matches: 'matches',
  groups: 'groups',
  group_messages: 'groupMessages',
  story_consents: 'stories',
  face_templates: 'faceTemplate',
  media_assets: 'media',
  data_export_requests: 'exports',
  safety_escalations: 'safety',
  age_verification_requests: 'ageChecks',
  reports: 'detach',
  login_attempts: 'detach',
  abuse_rule_hits: 'detach',
  inbox_items: 'detach',
  notifications: 'detach',
  beta_invites: 'detach',
  group_members: 'detach',
  admin_saved_views: 'savedViews',
  consent_records: 'kept',
  help_article_votes: 'kept',
  privacy_requests: 'kept',
  privacy_evidence: 'kept',
  moderation_actions: 'kept',
  moderation_cases: 'kept',
  appeals: 'kept',
  account_restrictions: 'kept',
  webhook_events: 'webhookEvents',
};

/** Tables whose `delete` row a named step does (conditions, order or a definer), not a plain delete. */
export const NAMED_DELETES: ReadonlySet<string> = new Set([
  'conversations',
  'messages',
  'matches',
  'group_messages',
  'story_consents',
  'face_templates',
  'media_assets',
  'entitlement_grants',
  'role_history',
  'data_export_requests',
]);

/** A row a named step handles: every non-delete row, and the deletes of NAMED_DELETES. */
export const isNamed = (row: ErasureManifestRow) =>
  row.action !== 'delete' || NAMED_DELETES.has(row.table);

/** The plain deletes: table and column, in manifest order. */
export const plainDeletes = (manifest: readonly ErasureManifestRow[] = ERASURE_MANIFEST) =>
  manifest
    .filter((row) => !isNamed(row) && !isCovered(row))
    .flatMap((row) =>
      [...row.columns, ...(row.unkeyed ?? [])].map((column) => ({ table: row.table, column })),
    );

export interface StepCounts {
  [step: string]: number;
}

/**
 * P-1059 (TRX-835; P-1057 E1): the member's data held by their address, not their id. Read
 * before the tombstone overwrites the address, in the same transaction.
 *   * Website newsletter subscriptions and waitlist entries are deleted by the address hash
 *     (SHA-256 of the trimmed, lower-cased address: the newsletter's `addressHash`, which the
 *     waitlist uses too). Waitlist joins are by e-mail only (0200), so there is no phone hash.
 *   * Contact-form submissions sent from the address are brought to the end of their retention, so
 *     `contact.retention` deletes them with their attachments and stored files on its next daily
 *     run, still keeping one a legal hold covers.
 */
export const addressHashOf = (email: string): Buffer =>
  createHash('sha256').update(email.trim().toLowerCase(), 'utf8').digest();

const byAddress = async (tx: Tx, member: string) => {
  const [user] = await rowsOf<{ email: string | null }>(
    tx,
    sql`SELECT email::text AS email FROM users WHERE id = ${member}::uuid`,
  );
  if (!user?.email) return { newsletter: 0, waitlist: 0, contact: 0 };
  const hash = addressHashOf(user.email);
  const newsletter = await rowsOf<unknown>(
    tx,
    sql`DELETE FROM newsletter_subscribers WHERE email_hash = ${hash} RETURNING 1`,
  );
  const waitlist = await rowsOf<unknown>(
    tx,
    sql`DELETE FROM waitlist_entries WHERE identifier_hash = ${hash} RETURNING 1`,
  );
  const contact = await rowsOf<unknown>(
    tx,
    sql`UPDATE contact_submissions SET retention_until = now() - interval '1 second'
         WHERE email = ${user.email} AND (retention_until IS NULL OR retention_until > now())
         RETURNING 1`,
  );
  return { newsletter: newsletter.length, waitlist: waitlist.length, contact: contact.length };
};

/**
 * The tombstone (DB-06 §6.3; GAP-DB06-01 is open, so this is the proposal `erasure.run` refuses to
 * run in production): status `deleted`, `deleted_at`, the identifying columns overwritten or nulled.
 * The address is a reserved `.invalid` one per member, so the unique e-mail index (live rows only)
 * and the lower-case check both hold. Written first, so the steps below that act only on a
 * tombstone (erase_member_entitlements, the 0105 report rule) see it; it is one transaction.
 */
const tombstone = (tx: Tx, member: string) =>
  tx.execute(sql`
    UPDATE users SET status = 'deleted', deleted_at = now(), deletion_scheduled_for = NULL,
           email = 'erased-' || id::text || '@erased.invalid', email_verified_at = NULL,
           first_name = 'Erased', last_name = NULL, country = NULL, signup_country_hint = NULL,
           last_active_at = NULL
     WHERE id = ${member}::uuid`);

/**
 * Conversations (one row for both members): a conversation with a message the message purge would
 * keep (0093's message_purge_held: a legal hold, or a report about it or between the pair that is
 * open, held or still missing its snapshot) stays with its held messages; its other messages go,
 * and so do the member's last-sender mark and the preview, which may quote a deleted message. Every
 * other conversation of the member goes, with its messages (cascade).
 */
const conversations = async (tx: Tx, member: string) => {
  const kept = await rowsOf<{ id: string }>(
    tx,
    sql`SELECT c.id::text AS id FROM conversations c
         WHERE ${member}::uuid IN (c.user_a, c.user_b)
           AND (has_legal_hold('conversation', c.id)
                OR EXISTS (SELECT 1 FROM messages x
                            WHERE x.conversation_id = c.id AND message_purge_held(c.id, x.id)))`,
  );
  const keptIds = `{${kept.map((k) => k.id).join(',')}}`;
  const spared = await rowsOf<unknown>(
    tx,
    sql`DELETE FROM messages x WHERE x.conversation_id = ANY (${keptIds}::uuid[])
          AND NOT message_purge_held(x.conversation_id, x.id) RETURNING 1`,
  );
  await tx.execute(sql`
    UPDATE conversations SET last_sender_id = NULL, last_message_preview = NULL
     WHERE id = ANY (${keptIds}::uuid[])`);
  const gone = await rowsOf<unknown>(
    tx,
    sql`DELETE FROM conversations c WHERE ${member}::uuid IN (c.user_a, c.user_b)
          AND NOT (c.id = ANY (${keptIds}::uuid[])) RETURNING 1`,
  );
  return { conversations: gone.length, conversationsKept: kept.length, messages: spared.length };
};

/** Matches go (one row for both), except one a kept conversation still points at (NO ACTION key). */
const matches = async (tx: Tx, member: string) =>
  (
    await rowsOf<unknown>(
      tx,
      sql`DELETE FROM matches mt WHERE ${member}::uuid IN (mt.user_a, mt.user_b)
            AND NOT EXISTS (SELECT 1 FROM conversations c WHERE c.match_id = mt.id) RETURNING 1`,
    )
  ).length;

/**
 * Group ownership (coordinator default, 18 Dec 2026): to the longest-standing active admin, else the
 * longest-standing active member, who becomes the owner; a group with no one left is closed
 * (status `deleted`). Runs before the member's own membership rows go.
 */
const groups = async (tx: Tx, member: string) => {
  const owned = await rowsOf<{ id: string }>(
    tx,
    sql`SELECT id::text AS id FROM groups
         WHERE owner_id = ${member}::uuid AND status NOT IN ('deleted', 'removed') FOR UPDATE`,
  );
  let transferred = 0;
  let closed = 0;
  for (const { id } of owned) {
    const [heir] = await rowsOf<{ user_id: string }>(
      tx,
      sql`SELECT user_id::text AS user_id FROM group_members
           WHERE group_id = ${id}::uuid AND user_id <> ${member}::uuid AND status = 'active'
           ORDER BY (role = 'admin') DESC, joined_at NULLS LAST, requested_at, user_id
           LIMIT 1`,
    );
    // One active owner per group (uq_group_one_owner): the member's own row goes first.
    await tx.execute(sql`
      DELETE FROM group_members WHERE group_id = ${id}::uuid AND user_id = ${member}::uuid`);
    if (heir) {
      await tx.execute(
        sql`UPDATE groups SET owner_id = ${heir.user_id}::uuid WHERE id = ${id}::uuid`,
      );
      await tx.execute(sql`
        UPDATE group_members SET role = 'owner'
         WHERE group_id = ${id}::uuid AND user_id = ${heir.user_id}::uuid`);
      transferred += 1;
    } else {
      await tx.execute(sql`
        UPDATE groups SET status = 'deleted', deleted_at = now() WHERE id = ${id}::uuid`);
      closed += 1;
    }
  }
  return { groupsTransferred: transferred, groupsClosed: closed };
};

/** The member's group posts go, except one under an unresolved or held report. */
const groupMessages = async (tx: Tx, member: string) =>
  (
    await rowsOf<unknown>(
      tx,
      sql`DELETE FROM group_messages gm WHERE gm.sender_id = ${member}::uuid
            AND NOT EXISTS (
              SELECT 1 FROM reports r
               WHERE r.subject_type = 'group_message' AND r.subject_id = gm.id
                 AND (r.status IN ('open', 'triaged', 'in_review') OR has_legal_hold('report', r.id)))
          RETURNING 1`,
    )
  ).length;

/**
 * Success stories (coordinator default, 18 Dec 2026): erasure withdraws the member's consent, so a
 * story they consented to is withdrawn, and unpublished if it was live or scheduled (archived:
 * the checks allow nothing else), then the consent rows go.
 */
const stories = async (tx: Tx, member: string) => {
  const withdrawn = await rowsOf<unknown>(
    tx,
    sql`UPDATE stories s
           SET consent_status = 'withdrawn', withdrawn_at = COALESCE(s.withdrawn_at, now()),
               archived_at = CASE WHEN s.status IN ('published', 'scheduled') THEN now() ELSE s.archived_at END,
               status = CASE WHEN s.status IN ('published', 'scheduled') THEN 'archived'::content_status_t ELSE s.status END
         WHERE s.id IN (SELECT sc.story_id FROM story_consents sc
                         WHERE sc.user_id = ${member}::uuid AND sc.story_id IS NOT NULL)
        RETURNING 1`,
  );
  await tx.execute(sql`DELETE FROM story_consents WHERE user_id = ${member}::uuid`);
  return withdrawn.length;
};

/**
 * The face template is marked deleted, as a biometric withdrawal does: `face_template.delete`
 * removes it at the vendor (a ban's hold keeps it, TRX-225). The one-way fingerprint stays only when
 * the deletion says so (`keep_face_fingerprint`, a ban).
 */
const faceTemplate = (tx: Tx, member: string, keepFingerprint: boolean) =>
  tx.execute(sql`
    UPDATE face_templates SET deleted_at = COALESCE(deleted_at, now()),
           dedupe_fingerprint = CASE WHEN ${keepFingerprint} THEN dedupe_fingerprint ELSE NULL END,
           -- P-1467: the FaceId's hash goes with the template, unless a ban keeps the template.
           vendor_face_ref_hash =
             CASE WHEN ${keepFingerprint} THEN vendor_face_ref_hash ELSE NULL END
     WHERE user_id = ${member}::uuid`);

/** Escalations stay while open (MOD-13); closed ones go. Check-ins go with the plain deletes. */
const safety = async (tx: Tx, member: string) =>
  (
    await rowsOf<unknown>(
      tx,
      sql`DELETE FROM safety_escalations WHERE user_id = ${member}::uuid
            AND status IN ('resolved', 'false_alarm') RETURNING 1`,
    )
  ).length;

/** An age check stays while open; a decided one goes (its photo with the member's media). */
const ageChecks = async (tx: Tx, member: string) =>
  (
    await rowsOf<unknown>(
      tx,
      sql`DELETE FROM age_verification_requests WHERE user_id = ${member}::uuid
            AND status <> 'open' RETURNING 1`,
    )
  ).length;

/**
 * The member's media is soft-deleted and due now, except an open age check's photo; the job then
 * purges it object by object (media/purge.ts), which spares report and appeal evidence and re-checks
 * the legal hold immediately before each object goes.
 */
const media = async (tx: Tx, member: string) =>
  (
    await rowsOf<unknown>(
      tx,
      sql`UPDATE media_assets SET deleted_at = COALESCE(deleted_at, now()), purge_after = now()
           WHERE user_id = ${member}::uuid
             AND id NOT IN (SELECT media_id FROM age_verification_requests
                             WHERE user_id = ${member}::uuid AND media_id IS NOT NULL)
          RETURNING 1`,
    )
  ).length;

/** References from rows that stay (other people's records, logs): nulled. */
const detach = async (tx: Tx, member: string) => {
  // The 0105 rule, tombstone variant (0209): the users row is a tombstone by now.
  await tx.execute(sql`UPDATE reports SET reporter_id = NULL WHERE reporter_id = ${member}::uuid`);
  await tx.execute(
    sql`UPDATE reports SET reported_user_id = NULL WHERE reported_user_id = ${member}::uuid`,
  );
  await tx.execute(sql`UPDATE login_attempts SET user_id = NULL WHERE user_id = ${member}::uuid`);
  await tx.execute(sql`UPDATE abuse_rule_hits SET user_id = NULL WHERE user_id = ${member}::uuid`);
  await tx.execute(
    sql`UPDATE inbox_items SET actor_user_id = NULL WHERE actor_user_id = ${member}::uuid`,
  );
  // P-1033 (TRX-809): another member's notification about them.
  await tx.execute(
    sql`UPDATE notifications SET actor_user_id = NULL WHERE actor_user_id = ${member}::uuid`,
  );
  await tx.execute(
    sql`UPDATE beta_invites SET redeemed_by = NULL WHERE redeemed_by = ${member}::uuid`,
  );
  await tx.execute(
    sql`UPDATE group_members SET removed_by = NULL WHERE removed_by = ${member}::uuid`,
  );
};

/**
 * P-1037 (TRX-813): the payloads of the member's inbound webhook rows are emptied. It runs first:
 * it matches by the member's e-mail (anonymised by the tombstone) and trusted contacts' numbers
 * (deleted by the plain deletes).
 */
const webhookEvents = async (tx: Tx, member: string) => {
  const [row] = await rowsOf<{ n: number }>(
    tx,
    sql`SELECT scrub_member_webhook_events(${member}::uuid) AS n`,
  );
  return Number(row?.n ?? 0);
};

/** Billing rows stay 7 years on the tombstone; their personal and free-text fields go (counsel). */
const billing = async (tx: Tx, member: string) => {
  await tx.execute(sql`
    UPDATE transactions SET card_last4 = NULL, ip_country = NULL, device_id = NULL
     WHERE user_id = ${member}::uuid`);
  await tx.execute(sql`
    UPDATE subscriptions SET cancel_reason = NULL, paused_reason = NULL
     WHERE user_id = ${member}::uuid`);
};

/**
 * One member's rows, in order, inside the caller's transaction. The caller has locked the deletion,
 * checked it is scheduled and due and that no legal hold covers the member.
 */
export const eraseMemberRows = async (
  tx: Tx,
  input: { deletionId: string; member: string; keepFaceFingerprint: boolean },
): Promise<{ counts: StepCounts; exportKeys: string[] }> => {
  const { member } = input;
  const scrubbedWebhooks = await webhookEvents(tx, member);
  // MOD-10's erasure port (GAP-MOD10-72): the member's web plan is cancelled through billing.sync's
  // hand-off, once per subscription (a second call adds nothing); a store plan keeps billing.
  await requestWebBillingHandoff(tx, {
    memberId: member,
    kind: 'erasure_cancel',
    requestedBy: 'erasure.run',
  });
  const addressed = await byAddress(tx, member);
  await tombstone(tx, member);
  const [entitlements] = await rowsOf<{ o_grants: number; o_history: number }>(
    tx,
    sql`SELECT o_grants, o_history FROM erase_member_entitlements(${member}::uuid)`,
  );
  const counts: StepCounts = {
    webhookEvents: scrubbedWebhooks,
    grants: entitlements?.o_grants ?? 0,
    roleHistory: entitlements?.o_history ?? 0,
    ...(await groups(tx, member)),
    ...(await conversations(tx, member)),
    matches: await matches(tx, member),
    groupMessages: await groupMessages(tx, member),
    stories: await stories(tx, member),
    safetyEscalations: await safety(tx, member),
    ageChecks: await ageChecks(tx, member),
    media: await media(tx, member),
    newsletter: addressed.newsletter,
    waitlist: addressed.waitlist,
    contactSubmissions: addressed.contact,
  };
  await faceTemplate(tx, member, input.keepFaceFingerprint);
  await detach(tx, member);
  await billing(tx, member);
  await tx.execute(sql`
    UPDATE admin_saved_views SET member_ids = array_remove(member_ids, ${member}::uuid)
     WHERE ${member}::uuid = ANY (member_ids)`);
  let rows = 0;
  for (const { table, column } of plainDeletes()) {
    const deleted = await rowsOf<unknown>(
      tx,
      sql`DELETE FROM ${sql.identifier(table)} WHERE ${sql.identifier(column)} = ${member}::uuid RETURNING 1`,
    );
    rows += deleted.length;
  }
  counts.rows = rows;
  // The export rows go last and hand back their archive keys (P-0708): a build that finished after
  // the job deleted the archives it could see has recorded a key since, and the job deletes that
  // object once this transaction commits. A build still running finds its row gone and deletes its
  // own archive (export-build.ts).
  const exportKeys = (
    await rowsOf<{ storage_key: string | null }>(
      tx,
      sql`DELETE FROM data_export_requests WHERE user_id = ${member}::uuid RETURNING storage_key`,
    )
  )
    .map((r) => r.storage_key)
    .filter((key): key is string => key !== null);
  counts.exports = exportKeys.length;
  // The proof of erasure stays (DB-06 §6.3), without the member's own words.
  await tx.execute(sql`
    UPDATE account_deletions SET status = 'executed', executed_at = now(), reason_note = NULL,
           error = NULL
     WHERE id = ${input.deletionId}::uuid`);
  return { counts, exportKeys };
};
