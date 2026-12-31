import type { Database, Tx } from '@1minitman/db';
import { sql, type SQL } from 'drizzle-orm';
import { ProblemError } from '../../../platform/errors';
import { createCursorCodec } from '../../../platform/pagination';
import { withAuditedAdminTx } from '../../admin-access';
import type { Incidents, IncidentView, VersionedIncident } from '../application/ports';
import { breachClock, LINK_TABLES, statusMayMove, type IncidentStatus } from '../domain/incidents';

// The security incidents register on PostgreSQL (MOD-17-API-05, P-0656; TRX-437), as the admin
// API login. `security_incidents` is the baseline's table (its CHECKs hold rule 13's timestamps);
// every write is one admin transaction with its audit row (`withAuditedAdminTx`). Reads write no
// audit row, as every other admin read. Times are read at full precision (`to_json`), so the
// version is exactly `updated_at`.

type Row = {
  id: string;
  public_ref: string;
  title: string;
  severity: number;
  category: string;
  status: IncidentStatus;
  owner_admin_id: string | null;
  aware_at: string;
  contained_at: string | null;
  resolved_at: string | null;
  regulator_notified_at: string | null;
  regulator_reference: string | null;
  regulator_notice: string | null;
  member_impact_count: number | null;
  summary: string | null;
  post_mortem_url: string | null;
  /** As stored: a break-glass close writes `type` where the register writes `kind`. */
  links: StoredLink[];
  timeline: IncidentView['timeline'];
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

type StoredLink = { kind?: string; type?: string; id?: string } & Record<string, unknown>;

/**
 * Kinds stored under another name (P-1352, TRX-1127): "This wasn't me" wrote its alert link as
 * `admin_security_alert` before it wrote the register's `security_alert`; rows already written
 * keep the old name and are answered by the register's.
 */
const STORED_KINDS: Readonly<Record<string, string>> = { admin_security_alert: 'security_alert' };

/**
 * A stored link in the answer's shape (P-0699, TRX-477): `closeBreakGlass` (packages/db) names
 * the kind `type`; the rest of the link is kept as written.
 */
export const linkView = (link: StoredLink) => {
  const { type, ...rest } = link;
  const kind = rest.kind ?? type;
  return {
    ...rest,
    // Own keys only (P-1357, TRX-1132): an inherited name such as `constructor` is not a rename.
    kind: kind !== undefined && Object.hasOwn(STORED_KINDS, kind) ? STORED_KINDS[kind] : kind,
  } as IncidentView['links'][number];
};

const iso = (column: SQL) => sql`to_json(${column}) #>> '{}'`;
const COLUMNS = sql`
  i.id::text AS id, i.public_ref, i.title, i.severity, i.category, i.status,
  i.owner_admin_id::text AS owner_admin_id,
  ${iso(sql`i.aware_at`)} AS aware_at, ${iso(sql`i.contained_at`)} AS contained_at,
  ${iso(sql`i.resolved_at`)} AS resolved_at,
  ${iso(sql`i.regulator_notified_at`)} AS regulator_notified_at,
  i.regulator_reference, i.regulator_notice, i.member_impact_count, i.summary,
  i.post_mortem_url, i.links, i.timeline, i.created_by::text AS created_by,
  ${iso(sql`i.created_at`)} AS created_at, ${iso(sql`i.updated_at`)} AS updated_at`;

export const incidentView = (row: Row, now: Date = new Date()): IncidentView => ({
  id: row.id,
  public_ref: row.public_ref,
  title: row.title,
  severity: row.severity,
  category: row.category as IncidentView['category'],
  status: row.status,
  owner_admin_id: row.owner_admin_id,
  aware_at: row.aware_at,
  contained_at: row.contained_at,
  resolved_at: row.resolved_at,
  regulator_notified_at: row.regulator_notified_at,
  regulator_reference: row.regulator_reference,
  regulator_notice: row.regulator_notice,
  member_impact_count: row.member_impact_count,
  summary: row.summary,
  post_mortem_url: row.post_mortem_url,
  links: row.links.map(linkView),
  timeline: row.timeline,
  breach_clock: breachClock(row, now),
  created_by: row.created_by,
  created_at: row.created_at,
  updated_at: row.updated_at,
});

const versioned = (row: Row): VersionedIncident => ({
  incident: incidentView(row),
  version: row.updated_at,
});

const one = async (tx: Pick<Tx, 'execute'>, id: string, lock = false): Promise<Row> => {
  const [row] = await tx.execute<Row>(sql`
    SELECT ${COLUMNS} FROM security_incidents i WHERE i.id = ${id}::uuid
    ${lock ? sql`FOR UPDATE` : sql``}`);
  if (!row) throw new ProblemError('not_found');
  return row;
};

/**
 * Rule 14: each linked row must exist (else 404, naming the link); a row with no incident yet
 * takes this one's id, a row already linked keeps its link. Answers the links to store.
 */
const claimLinks = async (
  tx: Tx,
  incidentId: string,
  links: readonly { kind: keyof typeof LINK_TABLES; id: string }[],
): Promise<void> => {
  for (const link of links) {
    const table = sql.identifier(LINK_TABLES[link.kind]);
    const found = await tx.execute(sql`SELECT 1 FROM ${table} WHERE id = ${link.id}::uuid`);
    if (found.length === 0) {
      throw new ProblemError('not_found', { detail: `No ${link.kind} ${link.id}.` });
    }
    await tx.execute(sql`
      UPDATE ${table} SET incident_id = ${incidentId}::uuid
       WHERE id = ${link.id}::uuid AND incident_id IS NULL`);
  }
};

/** The links already held plus new ones, each once. */
const mergeLinks = (held: StoredLink[], added: readonly StoredLink[]): StoredLink[] => {
  const key = (l: StoredLink) => `${linkView(l).kind}:${l.id}`;
  const seen = new Set(held.map(key));
  const kept = [...held];
  for (const link of added) {
    if (seen.has(key(link))) continue;
    seen.add(key(link));
    kept.push(link);
  }
  return kept;
};

/** The fields an incident's audit row may show as values; others show only that they changed. */
const PLAIN = [
  'status',
  'severity',
  'category',
  'title',
  'owner_admin_id',
  'member_impact_count',
  'regulator_notified_at',
  'regulator_reference',
  'post_mortem_url',
  'contained_at',
  'resolved_at',
  'links',
];

/** What the audit row compares: never the regulator notice's text nor the timeline's notes. */
const audited = (row: Row) => ({
  status: row.status,
  severity: row.severity,
  category: row.category,
  title: row.title,
  owner_admin_id: row.owner_admin_id,
  member_impact_count: row.member_impact_count,
  regulator_notified_at: row.regulator_notified_at,
  regulator_reference: row.regulator_reference,
  regulator_notice: row.regulator_notice,
  summary: row.summary,
  post_mortem_url: row.post_mortem_url,
  contained_at: row.contained_at,
  resolved_at: row.resolved_at,
  links: row.links.map(linkView),
  timeline_entries: row.timeline.length,
});

const listCodec = createCursorCodec({
  list: 'admin.network.incidents',
  sort: 'aware_at:desc',
  kind: 'timestamp',
});

export const postgresIncidents = (database: Database): Incidents => ({
  async list(query) {
    const after = listCodec.decode(query.cursor);
    // The key is whole microseconds since the epoch, as `keysetKey` and the codec carry a
    // timestamp: an ISO text or a JavaScript Date would round and skip or repeat rows.
    const afterKey = after
      ? sql`(timestamptz 'epoch' + (${after.key}::bigint / 1000000) * interval '1 second'
              + (${after.key}::bigint % 1000000) * interval '1 microsecond')`
      : null;
    const rows = await database.db.execute<Row & { cursor_key: string }>(sql`
      SELECT ${COLUMNS},
             ((extract(epoch from i.aware_at) * 1000000)::bigint)::text AS cursor_key
        FROM security_incidents i
       WHERE true
         ${query.status ? sql`AND i.status = ${query.status}` : sql``}
         ${query.severity === undefined ? sql`` : sql`AND i.severity = ${query.severity}`}
         ${afterKey ? sql`AND (i.aware_at, i.id) < (${afterKey}, ${after!.id}::uuid)` : sql``}
       ORDER BY i.aware_at DESC, i.id DESC
       LIMIT ${query.limit + 1}`);
    const page = [...rows].slice(0, query.limit);
    const last = page[page.length - 1];
    const more = rows.length > query.limit;
    return {
      items: page.map((row) => incidentView(row)),
      next_cursor:
        more && last
          ? listCodec.encode({ key: last.cursor_key, id: last.id, toward: 'next' })
          : null,
      prev_cursor: null,
      has_more: more,
    };
  },

  async get(id) {
    return versioned(await one(database.db, id));
  },

  async create(actor, input) {
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const links = input.links ?? [];
      const [created] = await tx.execute<{ id: string }>(sql`
        INSERT INTO security_incidents (title, severity, category, summary, aware_at,
                                        member_impact_count, links, created_by)
        VALUES (${input.title}, ${input.severity}, ${input.category}, ${input.summary ?? null},
                COALESCE(${input.aware_at ?? null}::timestamptz, now()), ${input.member_impact_count ?? null},
                ${JSON.stringify(mergeLinks([], links))}::jsonb, ${actor.adminId}::uuid)
        RETURNING id::text AS id`);
      await claimLinks(tx, created!.id, links);
      const row = await one(tx, created!.id);
      await audit({
        action: 'security.incident.create',
        targetType: 'security_incident',
        targetId: row.id,
        before: null,
        after: audited(row),
        plain: PLAIN,
      });
      return versioned(row);
    });
  },

  async patch(actor, id, input, expected) {
    return withAuditedAdminTx(database, actor.context, async (tx, audit) => {
      const before = await one(tx, id, true);
      if (before.updated_at !== expected) {
        throw new ProblemError('precondition_failed', {
          detail: 'The incident changed since it was read.',
        });
      }
      const to = input.status ?? before.status;
      if (!statusMayMove(before.status, to)) {
        throw new ProblemError('illegal_state', {
          detail: `An incident cannot go back from ${before.status} to ${to}.`,
        });
      }
      // Rule 13: entering a status stamps its time; a jump forward stamps the skipped ones too.
      const contained = to !== 'open' && !before.contained_at;
      const resolved = (to === 'resolved' || to === 'post_mortem') && !before.resolved_at;
      const links = input.links ?? [];
      const note = input.note
        ? sql`timeline || jsonb_build_array(jsonb_build_object(
                'at', to_json(now()) #>> '{}', 'admin_id', ${actor.adminId}::text,
                'note', ${input.note}::text))`
        : sql`timeline`;
      const set = (field: string, value: unknown, cast: SQL = sql``) =>
        value === undefined ? sql`` : sql`, ${sql.identifier(field)} = ${value as never}${cast}`;
      await tx.execute(sql`
        UPDATE security_incidents
           SET status = ${to},
               contained_at = ${contained ? sql`now()` : sql`contained_at`},
               resolved_at = ${resolved ? sql`now()` : sql`resolved_at`},
               timeline = ${note},
               links = ${JSON.stringify(mergeLinks(before.links, links))}::jsonb
               ${set('owner_admin_id', input.owner_admin_id, sql`::uuid`)}
               ${set('member_impact_count', input.member_impact_count)}
               ${set('summary', input.summary)}
               ${set('regulator_notified_at', input.regulator_notified_at, sql`::timestamptz`)}
               ${set('regulator_reference', input.regulator_reference)}
               ${set('regulator_notice', input.regulator_notice)}
               ${set('post_mortem_url', input.post_mortem_url)}
         WHERE id = ${id}::uuid`);
      await claimLinks(tx, id, links);
      const after = await one(tx, id);
      await audit({
        action: 'security.incident.update',
        targetType: 'security_incident',
        targetId: id,
        before: audited(before),
        after: audited(after),
        plain: PLAIN,
      });
      return versioned(after);
    });
  },
});
