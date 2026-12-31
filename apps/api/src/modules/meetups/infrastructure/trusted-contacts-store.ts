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
// P-1283 (TRX-1057): the member's `trusted_contact` consent record is written in the same
// transaction, after the member's row is locked, so two devices cannot race an add and a remove.
// A grant on every add; a withdrawal only when a remove leaves no live contact, carrying the
// latest grant's version (none when the member was never recorded as granting: a contact added
// before P-1283 has no grant to withdraw).

const TRUSTED_CONTACT_SCREEN = 'LG4';

const lockMember = (tx: Tx, memberId: string) =>
  tx.execute(sql`SELECT 1 FROM users WHERE id = ${memberId}::uuid FOR UPDATE`);

const consent = (
  tx: Tx,
  memberId: string,
  action: 'granted' | 'withdrawn',
  record: { version: string; ip: string | null; userAgent: string | null },
) =>
  // Append-only: an INSERT, never an UPDATE or DELETE (the trigger forbids both).
  tx.execute(sql`
    INSERT INTO consent_records (user_id, kind, action, version, screen_code, ip, user_agent)
    VALUES (${memberId}::uuid, 'trusted_contact', ${action}::consent_action_t, ${record.version},
            ${TRUSTED_CONTACT_SCREEN}, ${record.ip}::inet, ${record.userAgent})`);

const rows = async <T>(tx: Tx | Database['db'], query: SQL) =>
  (await tx.execute(query)) as unknown as T[];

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
    add: (memberId, input, record) =>
      as(memberId, async (tx) => {
        await lockMember(tx, memberId);
        const written = await addTrustedContact(tx, { actorId: memberId, ...input });
        if (written.ok) await consent(tx, memberId, 'granted', record);
        return written;
      }),
    remove: (memberId, contactId, origin) =>
      as(memberId, async (tx) => {
        await lockMember(tx, memberId);
        const live = await rows<{ id: string }>(
          tx,
          sql`SELECT id::text AS id FROM trusted_contacts
               WHERE user_id = ${memberId}::uuid AND removed_at IS NULL`,
        );
        const written = await removeTrustedContact(tx, { actorId: memberId, contactId });
        const last = live.length === 1 && live[0]!.id === contactId.toLowerCase();
        if (written.ok && last) {
          const [grant] = await rows<{ version: string }>(
            tx,
            sql`SELECT version FROM consent_records
                 WHERE user_id = ${memberId}::uuid AND kind = 'trusted_contact'
                   AND action = 'granted'
                 ORDER BY created_at DESC, id DESC LIMIT 1`,
          );
          if (grant)
            await consent(tx, memberId, 'withdrawn', { version: grant.version, ...origin });
        }
        return written;
      }),
    locale: async (memberId) => {
      const [row] = await rows<{ locale: string }>(
        database.db,
        sql`SELECT locale::text AS locale FROM users
             WHERE id = ${memberId}::uuid AND deleted_at IS NULL`,
      );
      return row ? row.locale : null;
    },
  };
};
