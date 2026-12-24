import type { Tx } from '@1minitman/db';
import { sql } from 'drizzle-orm';
import { isSafetyChannelSql } from '../../support';

// The dispute evidence pack (MOD-10-API-08c, P-0525; ADM A20; TRX-312). Seven sections, built from
// what we hold about the disputed payment, for the admin to review before declining a chargeback.
// Privacy (coordinator, 15 Dec 2026): facts and counts only. No member name, e-mail, IP address,
// user agent or message text; the purchase country only; support tickets by their reference only.
// A section we hold nothing for says so (`recorded: false`): the purchase-time fields on
// `transactions` are not written yet (GAP-MOD10-83). The PDF of the kept sections is GAP-MOD10-81,
// and sending it to Flutterwave GAP-MOD10-82.

export const EVIDENCE_SECTIONS = [
  'receipt',
  'terms',
  'refund_policy',
  'service',
  'purchase_context',
  'three_ds',
  'communications',
] as const;
export type EvidenceKey = (typeof EVIDENCE_SECTIONS)[number];

export interface EvidenceSection {
  key: EvidenceKey;
  /** False when we hold nothing for it. */
  recorded: boolean;
  /** Kept in the pack; the admin removes what is not needed when declining. */
  included: boolean;
  facts: Record<string, unknown>;
}

type Row = Record<string, unknown>;
const rows = async (tx: Tx, query: ReturnType<typeof sql>) =>
  (await tx.execute(query)) as unknown as Row[];
const iso = (column: ReturnType<typeof sql>) =>
  sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** The disputed payment's facts the sections start from. */
export interface DisputedPayment {
  transactionId: string;
  userId: string;
  productCode: string;
  amountUsdCents: number;
  /** When it was paid (`occurred_at`, else when recorded). */
  paidAt: string;
  refundPolicyDocumentId: string | null;
  threeDsResult: string | null;
  deviceId: string | null;
  ipCountry: string | null;
}

const section = (
  key: EvidenceKey,
  recorded: boolean,
  facts: Record<string, unknown>,
): EvidenceSection => ({ key, recorded, included: true, facts });

/**
 * Builds every section, in ADM A20's order. A support ticket on channel `safety` is never listed,
 * whoever builds the pack: nothing that is trust and safety's leaves the platform for a payment
 * processor (coordinator, 16 Dec 2026; GAP-MOD14-55, P-0641).
 */
export const buildEvidence = async (tx: Tx, paid: DisputedPayment): Promise<EvidenceSection[]> => {
  const at = paid.paidAt;

  // (1) The invoice, or the payment itself while no invoice was issued.
  const [invoice] = await rows(
    tx,
    sql`
      SELECT number, ${iso(sql`issued_at`)} AS issued_at, line_description,
             subtotal_usd_cents::int AS subtotal_usd_cents, credit_usd_cents::int AS credit_usd_cents,
             total_usd_cents::int AS total_usd_cents
        FROM invoices WHERE transaction_id = ${paid.transactionId}::uuid`,
  );
  const receipt = section('receipt', Boolean(invoice), {
    product_code: paid.productCode,
    amount_usd_cents: paid.amountUsdCents,
    paid_at: at,
    invoice: invoice ?? null,
  });

  // (2) The terms and privacy notice in force when the member paid: of each kind, the latest
  // consent before the payment, shown only when it was a grant (a later withdrawal ends it).
  const consents = await rows(
    tx,
    sql`
      SELECT kind, version, accepted_at FROM (
        SELECT DISTINCT ON (kind) kind::text AS kind, action::text AS action, version,
               ${iso(sql`created_at`)} AS accepted_at
          FROM consent_records
         WHERE user_id = ${paid.userId}::uuid AND kind IN ('terms', 'privacy')
           AND created_at <= ${at}::timestamptz
         ORDER BY kind, created_at DESC, id DESC) latest
       WHERE action = 'granted'
       ORDER BY kind`,
  );
  const terms = section('terms', consents.length > 0, { accepted: consents });

  // (3) The refund policy shown at purchase, as recorded on the payment (GAP-MOD10-83).
  const [policy] = paid.refundPolicyDocumentId
    ? await rows(
        tx,
        sql`
          SELECT version, locale::text AS locale, ${iso(sql`effective_at`)} AS effective_at
            FROM legal_documents WHERE id = ${paid.refundPolicyDocumentId}::uuid`,
      )
    : [];
  const refundPolicy = section('refund_policy', Boolean(policy), { document: policy ?? null });

  // (4) Proof of service: the access the payment gave, and how it was used (counts only).
  const [grant] = await rows(
    tx,
    sql`
      SELECT source::text AS source, plan_code::text AS plan_code,
             ${iso(sql`starts_at`)} AS starts_at, ${iso(sql`ends_at`)} AS ends_at,
             ${iso(sql`revoked_at`)} AS revoked_at,
             ${iso(sql`LEAST(COALESCE(ends_at, 'infinity'), COALESCE(revoked_at, 'infinity'), now())`)} AS used_until
        FROM entitlement_grants
       WHERE user_id = ${paid.userId}::uuid AND source IN ('subscription', 'badge')
         AND starts_at >= ${at}::timestamptz - interval '1 day'
       ORDER BY starts_at LIMIT 1`,
  );
  let service = section('service', false, { grant: null });
  if (grant) {
    const from = grant.starts_at as string;
    const until = grant.used_until as string;
    const usage = await rows(
      tx,
      sql`
        SELECT metric::text AS metric, sum(count)::int AS count FROM usage_counters
         WHERE user_id = ${paid.userId}::uuid
           AND period_start >= ${from}::timestamptz::date AND period_start <= ${until}::timestamptz::date
         GROUP BY metric ORDER BY metric`,
    );
    const [sent] = await rows(
      tx,
      sql`
        SELECT count(*)::int AS n FROM messages
         WHERE sender_id = ${paid.userId}::uuid
           AND created_at >= ${from}::timestamptz AND created_at < ${until}::timestamptz`,
    );
    service = section('service', true, {
      grant: {
        source: grant.source,
        plan_code: grant.plan_code,
        starts_at: grant.starts_at,
        ends_at: grant.ends_at,
        revoked_at: grant.revoked_at,
      },
      usage: Object.fromEntries(usage.map((u) => [u.metric, u.count])),
      messages_sent: sent?.n ?? 0,
    });
  }

  // (5) Where and on what it was bought: the country and the device's platform only.
  const [device] = paid.deviceId
    ? await rows(
        tx,
        sql`SELECT platform::text AS platform FROM devices WHERE id = ${paid.deviceId}::uuid`,
      )
    : [];
  const context = section('purchase_context', Boolean(paid.ipCountry || device), {
    ip_country: paid.ipCountry,
    device_platform: device?.platform ?? null,
  });

  // (6) The card check at payment.
  const threeDs = section('three_ds', paid.threeDsResult !== null, {
    result: paid.threeDsResult,
  });

  // (7) Prior contact: the member's support tickets, by reference only; never a safety ticket
  // (GAP-MOD14-55).
  const tickets = await rows(
    tx,
    sql`
      SELECT st.public_ref AS ref, ${iso(sql`st.created_at`)} AS opened_at
        FROM support_tickets st
       WHERE st.user_id = ${paid.userId}::uuid
         AND NOT ${isSafetyChannelSql(sql`st.channel`)}
       ORDER BY st.created_at, st.id LIMIT 50`,
  );
  const communications = section('communications', tickets.length > 0, { tickets });

  return [receipt, terms, refundPolicy, service, context, threeDs, communications];
};
