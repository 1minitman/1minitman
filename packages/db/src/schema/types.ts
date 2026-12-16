import { customType } from 'drizzle-orm/pg-core';

/** Case-insensitive text (extension citext): emails, nicknames. */
export const citext = customType<{ data: string }>({ dataType: () => 'citext' });

/** An IP address (inet), as text: `203.0.113.7` or `2001:db8::1`. */
export const inet = customType<{ data: string }>({ dataType: () => 'inet' });

/** An IP network (cidr), as text: `203.0.113.0/24`. */
export const cidr = customType<{ data: string }>({ dataType: () => 'cidr' });

/** Domain `iso_country`: an ISO 3166-1 alpha-2 country code. */
export const isoCountry = customType<{ data: string }>({ dataType: () => 'iso_country' });

/** Domain `sha256_hash`: a 32-byte SHA-256 digest. Use this, not `bytea`, for columns of that domain. */
export const sha256Hash = customType<{ data: Uint8Array }>({ dataType: () => 'sha256_hash' });

/** Domain `app_locale` (`en`, `pcm`, `fr`). Scalar columns use `text().$type<AppLocale>()`; arrays of
 * the domain need this type, as the catalogue reports them as `app_locale[]`. */
export const appLocale = customType<{ data: string }>({ dataType: () => 'app_locale' });
/** Domain `e164` (a phone number in E.164 form) over text. */
export const e164 = customType<{ data: string }>({ dataType: () => 'e164' });

/** Raw bytes (plain `bytea` columns: encrypted values, keys). Domain `sha256_hash` columns use `sha256Hash`. */
export const bytea = customType<{ data: Uint8Array }>({ dataType: () => 'bytea' });

export interface GeoPoint {
  longitude: number;
  latitude: number;
}

/**
 * PostGIS geography(Point, 4326). Written as EWKT; read it with ST_X / ST_Y in the query
 * (the driver returns hex EWKB, which we never parse in application code).
 */
export const geographyPoint = customType<{ data: GeoPoint; driverData: string }>({
  dataType: () => 'geography(Point, 4326)',
  toDriver: ({ longitude, latitude }) => `SRID=4326;POINT(${longitude} ${latitude})`,
});

/** timestamptz as a JS Date, the default for every model in this package. */
export const TIMESTAMPTZ = { withTimezone: true, mode: 'date' } as const;
