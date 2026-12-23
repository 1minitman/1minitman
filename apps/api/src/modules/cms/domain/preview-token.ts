import { createHmac } from 'node:crypto';
import {
  CMS_EXPORT_CONTENT_TYPES,
  CMS_LOCALES,
  PREVIEW_TOKEN_PATTERN,
  type CmsExportContentType,
} from '@1minitman/contracts';
import { constantTimeEqual } from '../../../platform/webhooks/vendor';

// A CMS preview link (MOD-15-API-07, P-0856; TRX-630; TRX-021, GAP-MOD15-02). Stateless: the
// token is `<base64url JSON payload>.<hex HMAC-SHA256(CMS_PREVIEW_SECRET, payload part)>`, with
// the item's type, id and locale and the expiry in unix seconds. Nothing is stored, so a link
// cannot be revoked before it expires (plan risk table: 7 days, `noindex`, draft content only).
// The payload is not secret (it names an item, never its content); the signature is the gate.

export interface PreviewClaims {
  entityType: CmsExportContentType;
  id: string;
  locale: (typeof CMS_LOCALES)[number];
  /** Unix seconds. */
  expiresAt: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const sign = (secret: string, payload: string): string =>
  createHmac('sha256', secret).update(payload).digest('hex');

/** The token for `claims`, signed with `secret`. */
export const signPreviewToken = (secret: string, claims: PreviewClaims): string => {
  const payload = Buffer.from(
    JSON.stringify({ t: claims.entityType, i: claims.id, l: claims.locale, e: claims.expiresAt }),
    'utf8',
  ).toString('base64url');
  return `${payload}.${sign(secret, payload)}`;
};

/**
 * The claims of a well-formed, correctly signed token that has not expired at `nowSeconds`; null
 * otherwise, whichever check failed. Never throws.
 */
export const verifyPreviewToken = (
  secret: string,
  token: string,
  nowSeconds: number,
): PreviewClaims | null => {
  if (!secret || !PREVIEW_TOKEN_PATTERN.test(token)) return null;
  const [payload, signature] = token.split('.') as [string, string];
  if (!constantTimeEqual(sign(secret, payload), signature)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { t, i, l, e } = parsed as Record<string, unknown>;
  if (
    typeof t !== 'string' ||
    !(CMS_EXPORT_CONTENT_TYPES as readonly string[]).includes(t) ||
    typeof i !== 'string' ||
    !UUID.test(i) ||
    typeof l !== 'string' ||
    !(CMS_LOCALES as readonly string[]).includes(l) ||
    typeof e !== 'number' ||
    !Number.isInteger(e) ||
    e <= nowSeconds
  ) {
    return null;
  }
  return {
    entityType: t as CmsExportContentType,
    id: i,
    locale: l as PreviewClaims['locale'],
    expiresAt: e,
  };
};

/** Whether `header` is `Bearer <token>` for the build token; constant time. Never throws. */
export const isBuildToken = (buildToken: string, header: string | undefined): boolean => {
  if (!buildToken || !header?.startsWith('Bearer ')) return false;
  return constantTimeEqual(
    sign('cms-build-token', header.slice('Bearer '.length)),
    sign('cms-build-token', buildToken),
  );
};
