import { withMemberTx, type Database, type Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import type { LivenessSessionRow, LivenessStore, LivenessTx } from '../application/liveness-ports';

// PostgreSQL side of the face check (MOD-06-API-04). `liveness_sessions`, `consent_records` and
// `verification_records` are read and written by the member's id; no template or video is here.

const row = (r: Record<string, unknown>): LivenessSessionRow => ({
  id: String(r.id),
  vendor: String(r.vendor),
  vendorSessionId: String(r.vendor_session_id),
  attemptNo: Number(r.attempt_no),
  status: r.status as LivenessSessionRow['status'],
  sentToManualReview: r.sent_to_manual_review === true,
});

const COLUMNS = sql`id::text AS id, vendor, vendor_session_id, attempt_no, status::text AS status,
  sent_to_manual_review`;

export const livenessTx = (tx: Tx, memberId: string): LivenessTx => {
  const scope = (applicationId: string | null) =>
    applicationId
      ? sql`badge_application_id = ${applicationId}::uuid`
      : sql`badge_application_id IS NULL`;
  return {
    tx,
    async biometricConsent() {
      const [latest] = await tx.execute<{ action: string }>(sql`
        SELECT action::text AS action FROM consent_records
         WHERE user_id = ${memberId}::uuid AND kind = 'biometric'
         ORDER BY created_at DESC, id DESC LIMIT 1`);
      return latest?.action === 'granted';
    },
    async triesUsed(applicationId) {
      const [r] = await tx.execute<{ n: number }>(sql`
        SELECT count(*)::int AS n FROM liveness_sessions
         WHERE user_id = ${memberId}::uuid AND ${scope(applicationId)}`);
      return Number(r?.n ?? 0);
    },
    async insertSession({ vendor, vendorSessionId, attemptNo, applicationId }) {
      await tx.execute(sql`
        INSERT INTO liveness_sessions (user_id, vendor, vendor_session_id, attempt_no, badge_application_id)
        VALUES (${memberId}::uuid, ${vendor}, ${vendorSessionId}, ${attemptNo}, ${applicationId}::uuid)`);
    },
    async session(vendorSessionId) {
      const [r] = await tx.execute<Record<string, unknown>>(sql`
        SELECT ${COLUMNS} FROM liveness_sessions
         WHERE vendor_session_id = ${vendorSessionId} AND user_id = ${memberId}::uuid FOR UPDATE`);
      return r ? row(r) : null;
    },
    async latestSession(applicationId) {
      const [r] = await tx.execute<Record<string, unknown>>(sql`
        SELECT ${COLUMNS} FROM liveness_sessions
         WHERE user_id = ${memberId}::uuid AND ${scope(applicationId)}
         ORDER BY attempt_no DESC, created_at DESC LIMIT 1 FOR UPDATE`);
      return r ? row(r) : null;
    },
    async complete(sessionId, status) {
      await tx.execute(sql`
        UPDATE liveness_sessions SET status = ${status}::verification_result_t, completed_at = now()
         WHERE id = ${sessionId}::uuid AND status = 'pending'`);
    },
    async sendToManualReview(sessionId) {
      await tx.execute(
        sql`UPDATE liveness_sessions SET sent_to_manual_review = true WHERE id = ${sessionId}::uuid`,
      );
    },
    async record({ kind, result, vendor, vendorRef, attemptNo, score, applicationId }) {
      await tx.execute(sql`
        INSERT INTO verification_records (user_id, kind, vendor, vendor_ref, attempt_no, result, score,
                                          badge_application_id)
        VALUES (${memberId}::uuid, ${kind}::verification_kind_t, ${vendor}, ${vendorRef}, ${attemptNo},
                ${result}::verification_result_t, ${score}, ${applicationId}::uuid)`);
    },
    async config(key) {
      const [r] = await tx.execute<{ value: unknown }>(
        sql`SELECT value FROM remote_config WHERE key = ${key}`,
      );
      return r?.value;
    },
  };
};

export const postgresLivenessStore = (database: Database): LivenessStore => ({
  inTransaction: (memberId, run) =>
    withMemberTx(database, memberId, (tx) => run(livenessTx(tx, memberId))),
});
