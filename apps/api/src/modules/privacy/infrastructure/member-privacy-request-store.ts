import { withMemberTx, type Database } from '@1minitman/db';
import type {
  MEMBER_PRIVACY_REQUEST_KINDS,
  MEMBER_RECTIFY_FIELDS,
  MemberPrivacyRequestSchema,
} from '@1minitman/contracts';
import { sql } from 'drizzle-orm';
import type { z } from 'zod';
import { ProblemError } from '../../../platform/errors';
import { sqlState } from '../domain/deletions';

// The member's own privacy requests (P-0802, TRX-577; GAP-MOD16-63). The open step is migration
// 0233's open_member_privacy_request() (definer, 0007 actor guard); the list reads the member's
// own rows under 0184's member policy. Nothing here logs the request.

export type MemberPrivacyRequestKind = (typeof MEMBER_PRIVACY_REQUEST_KINDS)[number];
export type MemberRectifyField = (typeof MEMBER_RECTIFY_FIELDS)[number];
export type MemberPrivacyRequest = z.infer<typeof MemberPrivacyRequestSchema>;

export interface MemberPrivacyRequests {
  open(
    memberId: string,
    input: { kind: MemberPrivacyRequestKind; field: MemberRectifyField | null },
  ): Promise<MemberPrivacyRequest>;
  list(memberId: string): Promise<MemberPrivacyRequest[]>;
}

const iso = (value: string | Date | null) =>
  value === null ? null : new Date(value).toISOString();

interface Row extends Record<string, unknown> {
  public_ref: string;
  kind: MemberPrivacyRequest['kind'];
  field: string | null;
  status: MemberPrivacyRequest['status'];
  created_at: string | Date;
  due_at: string | Date;
  completed_at: string | Date | null;
}

const fromRow = (row: Row): MemberPrivacyRequest => ({
  public_ref: row.public_ref,
  kind: row.kind,
  field: row.field,
  status: row.status,
  created_at: iso(row.created_at)!,
  due_at: iso(row.due_at)!,
  completed_at: iso(row.completed_at),
});

const COLUMNS = sql`public_ref, kind::text AS kind, field, status, created_at, due_at, completed_at`;

/** Every message along the error's `cause` chain: drizzle wraps the database error as its cause. */
const messagesOf = (error: unknown): string => {
  const out: string[] = [];
  for (let e: unknown = error; e; e = (e as { cause?: unknown }).cause) {
    const message = (e as { message?: unknown }).message;
    if (typeof message === 'string') out.push(message);
  }
  return out.join('\n');
};

/**
 * The answer for a refusal of open_member_privacy_request(): P0001 is 409 `privacy_request_open`;
 * 55000 is a missing `privacy.sla_days` key (503) or an account state the guard let through just
 * before it changed (a scheduled deletion, 409 `deletion_state`); a member gone meanwhile (P0002)
 * is no longer signed in. Anything else is passed on.
 */
export const privacyRequestRefusal = (error: unknown): ProblemError | null => {
  switch (sqlState(error)) {
    case 'P0001':
      return new ProblemError('privacy_request_open');
    case '55000':
      return messagesOf(error).includes('sla missing')
        ? new ProblemError(
            'dependency_unavailable',
            { detail: 'privacy.sla_days is not set' },
            { expected: true },
          )
        : new ProblemError('deletion_state');
    case '22023':
      return new ProblemError('validation');
    default:
      return null;
  }
};

export const postgresMemberPrivacyRequests = (database: Database): MemberPrivacyRequests => ({
  async open(memberId, { kind, field }) {
    try {
      return await withMemberTx(database, memberId, async (tx) => {
        const [made] = await tx.execute<{ public_ref: string }>(sql`
          SELECT public_ref FROM open_member_privacy_request(
            ${memberId}::uuid, ${kind}::privacy_request_t, ${field}::text)`);
        const [row] = await tx.execute<Row>(sql`
          SELECT ${COLUMNS} FROM privacy_requests
           WHERE user_id = ${memberId}::uuid AND public_ref = ${made!.public_ref}`);
        return fromRow(row!);
      });
    } catch (error) {
      throw privacyRequestRefusal(error) ?? error;
    }
  },

  async list(memberId) {
    const rows = await withMemberTx(database, memberId, (tx) =>
      tx.execute<Row>(sql`
        SELECT ${COLUMNS} FROM privacy_requests
         WHERE user_id = ${memberId}::uuid
         ORDER BY created_at DESC, id DESC`),
    );
    return [...rows].map(fromRow);
  },
});
