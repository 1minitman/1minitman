import {
  addTrustedContact,
  removeTrustedContact,
  withMemberTx,
  type Database,
  type Tx,
} from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import type { TrustedContactRow, TrustedContactsStore } from '../application/trusted-contacts';

// Trusted contacts on PostgreSQL (MOD-13-API-05, P-0568; TRX-353), in the member's own
// transaction: reads under 0080's own-row policy, writes through 0165's definers.

const rows = async <T>(tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as T[];

const iso = (column: SQL) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

interface Raw {
  id: string;
  name: string;
  phone: string;
  channel: 'sms' | 'whatsapp';
  relationship: string | null;
  status: string;
  opted_in_at: string | null;
  created_at: string;
}

const toRow = (r: Raw): TrustedContactRow => ({
  id: r.id,
  name: r.name,
  phone: r.phone,
  channel: r.channel,
  relationship: r.relationship,
  status: r.status,
  optedInAt: r.opted_in_at,
  createdAt: r.created_at,
});

const COLUMNS = sql`t.id::text AS id, t.name, t.phone::text AS phone, t.channel::text AS channel,
  t.relationship, t.status::text AS status, ${iso(sql`t.opted_in_at`)} AS opted_in_at,
  ${iso(sql`t.created_at`)} AS created_at`;

export const postgresTrustedContactsStore = (database: Database): TrustedContactsStore => {
  const as = <T>(memberId: string, run: (tx: Tx) => Promise<T>) =>
    withMemberTx(database, memberId, run);
  return {
    list: (memberId) =>
      as(memberId, async (tx) =>
        (
          await rows<Raw>(
            tx,
            sql`SELECT ${COLUMNS} FROM trusted_contacts t
                 WHERE t.user_id = ${memberId}::uuid AND t.removed_at IS NULL
                 ORDER BY t.created_at, t.id`,
          )
        ).map(toRow),
      ),
    read: (memberId, contactId) =>
      as(memberId, async (tx) => {
        const [raw] = await rows<Raw>(
          tx,
          sql`SELECT ${COLUMNS} FROM trusted_contacts t
               WHERE t.id = ${contactId}::uuid AND t.user_id = ${memberId}::uuid`,
        );
        return raw ? toRow(raw) : null;
      }),
    add: (memberId, input) =>
      as(memberId, (tx) => addTrustedContact(tx, { actorId: memberId, ...input })),
    remove: (memberId, contactId) =>
      as(memberId, (tx) => removeTrustedContact(tx, { actorId: memberId, contactId })),
  };
};
