import { enqueueNotification, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { HELD_RATE_LIMIT, type ContactStore, type SubmissionTx } from '../application/submit';
import type { UploadRow } from '../domain/rules';

// `contact_submissions` on the member API login (MOD-14-API-07, P-0565; TRX-350): no row-level
// security on it, `web_uploads` or `notifications`. The row is written first; its uploads, routing
// and acknowledgement in the same transaction.

/** A `{a,b}` array literal: the ids are UUIDs the contract has checked. */
const uuidList = (ids: readonly string[]) => `{${ids.join(',')}}`;

const statements = (tx: Tx): SubmissionTx => ({
  tx,
  async newId() {
    const rows = await tx.execute<{ id: string }>(sql`SELECT uuid_v7()::text AS id`);
    return rows[0]!.id;
  },
  async insert(row) {
    const rows = await tx.execute<{ reference: string; priority: 'normal' | 'urgent' }>(sql`
      INSERT INTO contact_submissions
        (id, kind, topic, name, email, message, payload_enc, source_page, locale, safety_category,
         ip_prefix, ip, user_agent, bot_score, retention_until)
      VALUES (${row.id}::uuid, ${row.kind}::contact_kind_t, ${row.topic}, ${row.name},
              ${row.email}::citext, ${row.message},
              ${row.payloadEnc === null ? null : Buffer.from(row.payloadEnc)}::bytea,
              ${row.sourcePage}, ${row.locale}::app_locale,
              ${row.safetyCategory}::web_safety_category_t, ${row.ipPrefix}::cidr,
              NULL, NULL, NULL, now() + make_interval(months => ${row.retentionMonths}::int))
      RETURNING reference, priority`);
    return rows[0]!;
  },
  async lockUploads(ids) {
    return tx.execute<UploadRow>(sql`
      SELECT id::text AS id, purpose, scan_status AS "scanStatus",
             attached_to_id IS NOT NULL AS attached
        FROM web_uploads WHERE id = ANY(${uuidList(ids)}::uuid[])
       FOR UPDATE`);
  },
  async attachUploads(submissionId, attach, record) {
    await tx.execute(sql`
      UPDATE web_uploads
         SET attached_to_type = 'contact_submissions', attached_to_id = ${submissionId}::uuid
       WHERE id = ANY(${uuidList(attach)}::uuid[]) AND attached_to_id IS NULL`);
    await tx.execute(sql`
      UPDATE contact_submissions SET attachment_ids = ${uuidList(record)}::uuid[]
       WHERE id = ${submissionId}::uuid`);
  },
  async hold(submissionId) {
    await tx.execute(sql`
      UPDATE contact_submissions SET routed_to = ${HELD_RATE_LIMIT} WHERE id = ${submissionId}::uuid`);
  },
  async route(submissionId, outcome) {
    await tx.execute(sql`
      UPDATE contact_submissions
         SET routed_to = ${outcome.routedTo}, status = 'routed',
             ticket_id = COALESCE(${outcome.ticketId ?? null}::uuid, ticket_id)
       WHERE id = ${submissionId}::uuid`);
  },
  async queueAck(input) {
    const recipient = {
      kind: 'contact' as const,
      channel: 'email' as const,
      addressEncrypted: input.addressEncrypted,
      addressHash: input.addressHash,
      sourceId: input.submissionId,
    };
    // One call per template, each naming its code, so the TRX-176 check can read the arguments.
    if (input.templateCode === 'W05') {
      await enqueueNotification(tx, {
        templateCode: 'W05',
        recipient,
        locale: input.locale,
        params: { reference: input.reference },
        dedupeKey: `contact_ack:${input.submissionId}`,
      });
      return;
    }
    await enqueueNotification(tx, {
      templateCode: 'W04',
      recipient,
      locale: input.locale,
      params: { reference: input.reference },
      dedupeKey: `contact_ack:${input.submissionId}`,
    });
  },
});

export const postgresContactStore = (database: Database): ContactStore => ({
  transaction: (fn) => database.db.transaction((tx) => fn(statements(tx))),
});
