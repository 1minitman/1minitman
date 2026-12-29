import type { Tx } from '@1minitman/db';
import { translate } from '@1minitman/i18n';
import { sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import type { ApprovalExecutor, ApprovalRegistry } from '../../admin-access';
import { linkDetection, proposable, reopenDetection } from '../../network-rules';
import { isTimeZone, secretKeyPath } from '../domain/platform-admin';
import { withConfigNews, type ConfigNews } from './config-news';

// The platform changes that need a second admin (MOD-02-API-06; rules 5, 15, 16, 23;
// GAP-MOD02-25 to GAP-MOD02-29, TRX-136), registered with the MOD-01 engine. As for flags and
// remote config (TRX-133), the approval's target is the row's table and key, the executor writes
// the approval id into the row, and in production `enforce_config_approval` accepts the write
// only under that approval: `security.rate_limits` on rate_limit_policies.key, `config.vendors` on
// vendor_settings.vendor, `config.markets` on countries.iso2 and cities.id.

type Row = Record<string, unknown>;
const fieldError = (path: string, message: string) => ({
  code: 'validation' as const,
  details: { errors: [{ path, code: 'invalid_format', message }] },
});
const rows = async (tx: Tx, query: SQL) => (await tx.execute(query)) as unknown as Row[];
const nonEmpty = (value: object) => Object.keys(value).length > 0;
/** `UPDATE … SET a = $1, b = $2` for the fields a change carries, cast as `casts` says. */
const setters = (change: Row, casts: Record<string, SQL> = {}): SQL[] =>
  Object.entries(change)
    .filter(([, value]) => value !== undefined)
    .map(([field, value]) => {
      const cast = casts[field];
      const param =
        value !== null && typeof value === 'object' ? JSON.stringify(value) : (value as never);
      return cast
        ? sql`${sql.identifier(field)} = ${param}::${cast}`
        : sql`${sql.identifier(field)} = ${param}`;
    });
const pick = (row: Row | undefined, fields: string[]) =>
  Object.fromEntries(fields.map((field) => [field, row?.[field] ?? null]));

/** After commit, every API instance reloads its rate-limit policies (rule 15). */
export type PolicyPublisher = () => Promise<unknown>;

// ---- Rate limits (GAP-MOD02-26) --------------------------------------------------------------

const rateLimitUpdate = z
  .object({
    max_requests: z.number().int().min(1).max(1_000_000),
    window_seconds: z.number().int().min(1).max(31_536_000),
    lockout_seconds: z.number().int().min(1).max(31_536_000).nullable(),
    is_active: z.boolean(),
    fail_closed: z.boolean(),
  })
  .partial()
  // P-0781 (MOD-17 rule 7; coordinator ruling (d)): a change proposed as the response to a
  // detection names it; the detection is linked when asked and reopened if the request closes.
  // It is not a policy field: never set, compared or audited as one.
  .extend({ detection_id: z.uuid().optional() })
  .strict()
  .refine((change) => policyFields(change).length > 0);
type RateLimitUpdate = z.infer<typeof rateLimitUpdate>;
/** The policy columns a change sets: every key but the detection link. */
function policyFields(change: object): string[] {
  return Object.keys(change).filter((key) => key !== 'detection_id');
}
const policyChange = (change: RateLimitUpdate): Row =>
  Object.fromEntries(
    policyFields(change).map((key) => [key, change[key as keyof RateLimitUpdate]]),
  );

const lockPolicy = async (tx: Tx, key: string | null) =>
  key === null
    ? undefined
    : (
        await rows(
          tx,
          sql`SELECT max_requests, window_seconds, lockout_seconds, is_active, fail_closed
                FROM rate_limit_policies WHERE key = ${key} FOR UPDATE`,
        )
      )[0];

export const rateLimitUpdateExecutor = (
  publish?: PolicyPublisher,
): ApprovalExecutor<RateLimitUpdate> => ({
  action: 'security.rate_limit.update',
  permissionKey: 'security.rate_limits',
  targetType: 'rate_limit_policies',
  parse: (change) => rateLimitUpdate.safeParse(change).data ?? null,
  async current(tx, key, change) {
    const row = await lockPolicy(tx, key);
    return row ? pick(row, policyFields(change)) : null;
  },
  async check(tx, key, change) {
    if (change.detection_id === undefined) return null;
    const subject = await proposable(tx, change.detection_id, {
      action: 'security.rate_limit.update',
      targetId: key,
    });
    return subject
      ? null
      : {
          code: 'illegal_state',
          details: { detail: 'This detection already has a response, or is dismissed.' },
        };
  },
  async afterRequest(tx, { approvalId, change, requestedBy, audit }) {
    if (change.detection_id === undefined) return;
    await linkDetection(tx, {
      detectionId: change.detection_id,
      approvalId,
      requestedBy,
      response: 'rate_limit',
      audit,
    });
  },
  onClosed: (tx, { approvalId }) => reopenDetection(tx, approvalId),
  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    const before = await lockPolicy(tx, targetId);
    await tx.execute(sql`
      UPDATE rate_limit_policies
         SET ${sql.join(setters(policyChange(change)), sql`, `)}, approval_id = ${approvalId}::uuid,
             updated_by = ${requestedBy}::uuid
       WHERE key = ${targetId}`);
    const fields = policyFields(change);
    return {
      before: pick(before, fields),
      after: policyChange(change),
      plain: fields,
      // Rule 15: the change reaches every API instance without a deploy.
      ...(publish ? { afterCommit: async () => void (await publish()) } : {}),
    };
  },
});

// ---- Vendors (GAP-MOD02-25, GAP-MOD02-27) ----------------------------------------------------

const vendorUpdate = z
  .object({
    settings: z.record(z.string(), z.unknown()),
    webhook_url: z
      .url({ protocol: /^https$/ })
      .max(500)
      .nullable(),
  })
  .partial()
  .strict()
  .refine(nonEmpty);
type VendorUpdate = z.infer<typeof vendorUpdate>;

const lockVendor = async (tx: Tx, vendor: string | null) =>
  vendor === null
    ? undefined
    : (
        await rows(
          tx,
          sql`SELECT settings, webhook_url, secret_version, secret_last4, rotation_due_at
                FROM vendor_settings WHERE vendor = ${vendor} FOR UPDATE`,
        )
      )[0];

export const vendorUpdateExecutor: ApprovalExecutor<VendorUpdate> = {
  action: 'config.vendor.update',
  permissionKey: 'config.vendors',
  targetType: 'vendor_settings',
  parse: (change) => vendorUpdate.safeParse(change).data ?? null,
  async current(tx, vendor, change) {
    const row = await lockVendor(tx, vendor);
    return row ? pick(row, Object.keys(change)) : null;
  },
  check(_tx, _vendor, change) {
    // Rule 16: the database refuses the same keys; this answers with the field instead of a 500.
    const path = change.settings ? secretKeyPath(change.settings) : null;
    return Promise.resolve(
      path ? fieldError(path, 'Secrets never go in settings; they live in the vault') : null,
    );
  },
  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    const before = await lockVendor(tx, targetId);
    await tx.execute(sql`
      UPDATE vendor_settings
         SET ${sql.join(setters(change, { settings: sql`jsonb` }), sql`, `)},
             approval_id = ${approvalId}::uuid, updated_by = ${requestedBy}::uuid
       WHERE vendor = ${targetId}`);
    const fields = Object.keys(change);
    return { before: pick(before, fields), after: change, plain: fields };
  },
};

/** The bell row of an approved rotation request (GAP-MOD02-25). */
export const VENDOR_ROTATE_NOTIFICATION = 'config.vendor.rotate';
const rotate = z.object({}).strict();

/**
 * GAP-MOD02-25: an approved rotation request touches no secret. It marks the secret due now,
 * records the metadata only (version, last four) and tells the super admins, who rotate it
 * outside the API; whoever rotates writes the new metadata.
 */
export const vendorRotateExecutor: ApprovalExecutor<Record<string, never>> = {
  action: 'config.vendor.rotate',
  permissionKey: 'config.vendors',
  targetType: 'vendor_settings',
  parse: (change) => (rotate.safeParse(change).success ? {} : null),
  async current(tx, vendor) {
    const row = await lockVendor(tx, vendor);
    return row ? { rotation_due_at: row.rotation_due_at ?? null } : null;
  },
  // The super admins' bell row and config.changed come from `withConfigNews` at registration.
  async execute(tx, { approvalId, targetId, requestedBy, audit: _audit }) {
    const before = await lockVendor(tx, targetId);
    const [after] = await rows(
      tx,
      sql`UPDATE vendor_settings
             SET rotation_due_at = now(), approval_id = ${approvalId}::uuid,
                 updated_by = ${requestedBy}::uuid
           WHERE vendor = ${targetId} RETURNING rotation_due_at`,
    );
    return {
      before: {
        rotation_due_at: before?.rotation_due_at ?? null,
        secret_version: before?.secret_version ?? null,
        secret_last4: before?.secret_last4 ?? null,
      },
      after: { rotation_due_at: after?.rotation_due_at ?? null },
      plain: ['rotation_due_at', 'secret_version'],
    };
  },
};

// ---- Markets (GAP-MOD02-28, GAP-MOD02-29; rule 23) -------------------------------------------

const NAME_KEY = /^[a-z0-9_.]{2,120}$/;
const countryFields = {
  name_key: z.string().regex(NAME_KEY),
  dial_code: z.string().regex(/^\+[0-9]{1,4}$/),
  emergency_number: z
    .string()
    .regex(/^[0-9]{2,6}$/)
    .nullable(),
  is_launch_market: z.boolean(),
  allows_international: z.boolean(),
  default_locale: z.enum(['en', 'pcm', 'fr']),
  timezone_default: z.string().min(3).max(64),
  default_market_status: z.enum(['beta', 'waitlist']).nullable(),
};
const countryCreate = z.object({ iso2: z.string().regex(/^[A-Z]{2}$/), ...countryFields }).strict();
type CountryCreate = z.infer<typeof countryCreate>;
const countryUpdate = z
  .object(countryFields)
  .partial()
  .extend({ verify_emergency_number: z.literal(true).optional() })
  .strict()
  .refine(nonEmpty);
type CountryUpdate = z.infer<typeof countryUpdate>;
const COUNTRY_CASTS = { default_locale: sql`app_locale` };

const timeZoneError = (path: string, zone: string | undefined) =>
  zone !== undefined && !isTimeZone(zone) ? fieldError(path, 'Not a known time zone') : null;

const lockCountry = async (tx: Tx, iso2: string | null) =>
  iso2 === null
    ? undefined
    : (
        await rows(
          tx,
          sql`SELECT name_key, dial_code, emergency_number, is_launch_market,
                     allows_international, default_locale::text AS default_locale,
                     timezone_default, default_market_status, emergency_number_verified_by,
                     emergency_number_verified_at
                FROM countries WHERE iso2 = ${iso2} FOR UPDATE`,
        )
      )[0];

export const countryCreateExecutor: ApprovalExecutor<CountryCreate> = {
  action: 'config.market.country.create',
  permissionKey: 'config.markets',
  targetType: 'countries',
  parse: (change) => countryCreate.safeParse(change).data ?? null,
  current: () => Promise.resolve({}),
  async check(tx, iso2, change) {
    const [taken] = await rows(tx, sql`SELECT 1 FROM countries WHERE iso2 = ${iso2}`);
    if (taken) return { code: 'duplicate', details: { detail: 'a country has this ISO code' } };
    return timeZoneError('timezone_default', change.timezone_default);
  },
  async execute(tx, { approvalId, targetId, change }) {
    const { iso2: _iso2, ...values } = change;
    await tx.execute(sql`
      INSERT INTO countries (iso2, name_key, dial_code, emergency_number, is_launch_market,
                             allows_international, default_locale, timezone_default,
                             default_market_status, approval_id)
      VALUES (${targetId}, ${values.name_key}, ${values.dial_code}, ${values.emergency_number},
              ${values.is_launch_market}, ${values.allows_international},
              ${values.default_locale}::app_locale, ${values.timezone_default},
              ${values.default_market_status}, ${approvalId}::uuid)`);
    return { before: null, after: values, plain: Object.keys(values) };
  },
};

const VERIFICATION = ['emergency_number_verified_by', 'emergency_number_verified_at'];

export const countryUpdateExecutor: ApprovalExecutor<CountryUpdate> = {
  action: 'config.market.country.update',
  permissionKey: 'config.markets',
  targetType: 'countries',
  parse: (change) => countryUpdate.safeParse(change).data ?? null,
  async current(tx, iso2, change) {
    const row = await lockCountry(tx, iso2);
    if (!row) return null;
    const { verify_emergency_number: verify, ...fields } = change;
    const touched = [
      ...Object.keys(fields),
      ...(verify || 'emergency_number' in fields ? VERIFICATION : []),
    ];
    return pick(row, touched);
  },
  async check(tx, iso2, change) {
    const zone = timeZoneError('timezone_default', change.timezone_default);
    if (zone) return zone;
    if (change.verify_emergency_number) {
      const row = await lockCountry(tx, iso2);
      const number = 'emergency_number' in change ? change.emergency_number : row?.emergency_number;
      if (!number) {
        return fieldError('verify_emergency_number', 'There is no emergency number to verify');
      }
    }
    return null;
  },
  async execute(tx, { approvalId, targetId, change, requestedBy }) {
    const before = await lockCountry(tx, targetId);
    const { verify_emergency_number: verify, ...fields } = change;
    // GAP-MOD02-29: verifying records the requester and the time it ran; a new number clears
    // the old verification unless it is verified in the same change.
    const verification = verify
      ? sql`emergency_number_verified_by = ${requestedBy}::uuid,
            emergency_number_verified_at = now()`
      : 'emergency_number' in fields
        ? sql`emergency_number_verified_by = NULL, emergency_number_verified_at = NULL`
        : null;
    const set = [...setters(fields, COUNTRY_CASTS), ...(verification ? [verification] : [])];
    const [after] = await rows(
      tx,
      sql`UPDATE countries SET ${sql.join(set, sql`, `)}, approval_id = ${approvalId}::uuid
           WHERE iso2 = ${targetId}
       RETURNING emergency_number_verified_by, emergency_number_verified_at`,
    );
    const touched = [...Object.keys(fields), ...(verification ? VERIFICATION : [])];
    return {
      before: pick(before, touched),
      after: { ...fields, ...(verification ? pick(after, VERIFICATION) : {}) },
      plain: touched,
    };
  },
};

const cityFields = {
  name: z.string().min(1).max(80),
  ascii_name: z.string().min(1).max(80),
  admin_area: z.string().min(1).max(120).nullable(),
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180),
  timezone: z.string().min(3).max(64),
  is_popular: z.boolean(),
  market_status: z.enum(['live', 'beta', 'waitlist']).nullable(),
  launch_note_key: z.string().regex(NAME_KEY).nullable(),
  display_order: z.number().int().min(0).max(32_767).nullable(),
};
const cityCreate = z.object({ country: z.string().regex(/^[A-Z]{2}$/), ...cityFields }).strict();
type CityCreate = z.infer<typeof cityCreate>;
const cityUpdate = z
  .object(cityFields)
  .partial()
  .strict()
  .refine(nonEmpty)
  .refine((change) => (change.latitude === undefined) === (change.longitude === undefined));
type CityUpdate = z.infer<typeof cityUpdate>;

const CITY_READ = sql`country::text AS country, name, ascii_name, admin_area,
  ST_Y(centroid::geometry) AS latitude, ST_X(centroid::geometry) AS longitude, timezone,
  is_popular, market_status, launch_note_key, display_order`;
const lockCity = async (tx: Tx, id: string | null) =>
  id === null || !/^[0-9]+$/.test(id)
    ? undefined
    : (await rows(tx, sql`SELECT ${CITY_READ} FROM cities WHERE id = ${Number(id)} FOR UPDATE`))[0];
const point = (latitude: number, longitude: number) =>
  sql`ST_SetSRID(ST_MakePoint(${longitude}, ${latitude}), 4326)::geography`;
/** The unique key (country, ascii_name, admin_area), checked before the database refuses it. */
const cityTaken = async (
  tx: Tx,
  city: { country: string; ascii_name: string; admin_area: string | null },
  except: number | null,
) =>
  (
    await rows(
      tx,
      sql`SELECT 1 FROM cities WHERE country = ${city.country} AND ascii_name = ${city.ascii_name}
            AND admin_area IS NOT DISTINCT FROM ${city.admin_area}
            ${except === null ? sql`` : sql`AND id <> ${except}`}`,
    )
  ).length > 0;
const DUPLICATE_CITY = {
  code: 'duplicate' as const,
  details: { detail: 'the country has a city with this name in this area' },
};

/**
 * GAP-MOD02-28: a new city has no id until its row exists, yet the production trigger compares
 * the approval's `target_id` with it. The executor takes the id from the sequence and writes it
 * into the approval in the same transaction, then inserts the row with that id.
 */
export const cityCreateExecutor: ApprovalExecutor<CityCreate> = {
  action: 'config.market.city.create',
  permissionKey: 'config.markets',
  targetType: 'cities',
  parse: (change) => cityCreate.safeParse(change).data ?? null,
  current: () => Promise.resolve({}),
  async check(tx, _target, change) {
    const [country] = await rows(tx, sql`SELECT 1 FROM countries WHERE iso2 = ${change.country}`);
    if (!country) return fieldError('country', 'No country has this ISO code');
    const zone = timeZoneError('timezone', change.timezone);
    if (zone) return zone;
    return (await cityTaken(tx, change, null)) ? DUPLICATE_CITY : null;
  },
  async execute(tx, { approvalId, change }) {
    const [next] = await rows(
      tx,
      sql`SELECT nextval(pg_get_serial_sequence('cities', 'id'))::int AS id`,
    );
    // `cities.id` is GENERATED ALWAYS: the taken id goes in with OVERRIDING SYSTEM VALUE.
    const id = Number(next?.id);
    await tx.execute(
      sql`UPDATE admin_approvals SET target_id = ${String(id)} WHERE id = ${approvalId}::uuid`,
    );
    await tx.execute(sql`
      INSERT INTO cities (id, country, name, ascii_name, admin_area, centroid, timezone, is_popular,
                          market_status, launch_note_key, display_order, approval_id)
      OVERRIDING SYSTEM VALUE
      VALUES (${id}, ${change.country}, ${change.name}, ${change.ascii_name}, ${change.admin_area},
              ${point(change.latitude, change.longitude)}, ${change.timezone}, ${change.is_popular},
              ${change.market_status}, ${change.launch_note_key}, ${change.display_order},
              ${approvalId}::uuid)`);
    // `target_id` is set above, for the trigger; reporting it names the city on the audit row too
    // (TRX-178).
    return {
      before: null,
      after: { id, ...change },
      plain: ['id', ...Object.keys(change)],
      createdId: String(id),
    };
  },
};

export const cityUpdateExecutor: ApprovalExecutor<CityUpdate> = {
  action: 'config.market.city.update',
  permissionKey: 'config.markets',
  targetType: 'cities',
  parse: (change) => cityUpdate.safeParse(change).data ?? null,
  async current(tx, id, change) {
    const row = await lockCity(tx, id);
    return row
      ? pick(
          { ...row, latitude: Number(row.latitude), longitude: Number(row.longitude) },
          Object.keys(change),
        )
      : null;
  },
  async check(tx, id, change) {
    const zone = timeZoneError('timezone', change.timezone);
    if (zone) return zone;
    if ('ascii_name' in change || 'admin_area' in change) {
      const row = await lockCity(tx, id);
      if (!row) return null;
      const next = {
        country: row.country as string,
        ascii_name: change.ascii_name ?? (row.ascii_name as string),
        admin_area:
          'admin_area' in change ? (change.admin_area ?? null) : (row.admin_area as string | null),
      };
      if (await cityTaken(tx, next, Number(id))) return DUPLICATE_CITY;
    }
    return null;
  },
  async execute(tx, { approvalId, targetId, change }) {
    const before = await lockCity(tx, targetId);
    const { latitude, longitude, ...fields } = change;
    const set = [
      ...setters(fields),
      ...(latitude !== undefined && longitude !== undefined
        ? [sql`centroid = ${point(latitude, longitude)}`]
        : []),
    ];
    await tx.execute(sql`
      UPDATE cities SET ${sql.join(set, sql`, `)}, approval_id = ${approvalId}::uuid
       WHERE id = ${Number(targetId)}`);
    const touched = Object.keys(change);
    return {
      before: pick(
        before
          ? { ...before, latitude: Number(before.latitude), longitude: Number(before.longitude) }
          : undefined,
        touched,
      ),
      after: change,
      plain: touched,
    };
  },
};

/**
 * Registers the platform executors with the MOD-01 engine; called once at start-up. `publish`
 * tells every API instance to reload its rate-limit policies after an approved change.
 */
/** The bell title of an approved rotation (GAP-MOD02-25). */
const rotateTitle = (vendor: string) =>
  (translate('en', 'admin.config.notification.vendor_rotate') as string).replace(
    '{vendor}',
    vendor,
  );

/**
 * Every executor here also tells the super admins (GAP-MOD02-34, GAP-MOD02-37): a bell row in
 * the change, `config.changed` through `news` after commit.
 */
export const registerPlatformExecutors = (
  registry: ApprovalRegistry,
  publish?: PolicyPublisher,
  news?: ConfigNews,
): void => {
  registry.register(withConfigNews(rateLimitUpdateExecutor(publish), 'rate_limit', news));
  registry.register(withConfigNews(vendorUpdateExecutor, 'vendor', news));
  registry.register(withConfigNews(vendorRotateExecutor, 'vendor', news, rotateTitle));
  registry.register(withConfigNews(countryCreateExecutor, 'country', news));
  registry.register(withConfigNews(countryUpdateExecutor, 'country', news));
  registry.register(withConfigNews(cityCreateExecutor, 'city', news));
  registry.register(withConfigNews(cityUpdateExecutor, 'city', news));
};
