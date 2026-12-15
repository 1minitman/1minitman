import {
  CMS_APPROVAL_SETTINGS,
  checkSettingsValue,
  isHttpsUrl,
  isInternalPath,
} from '@1minitman/contracts';
import type { ContentIssue } from './content';

/*
 * A28 site settings and redirects (MOD-15-API-04, P-0579; TRX-364; plan §4.3 rules 13–14). Pure.
 */

/** True when a key changes only through a second admin's approval, in every environment. */
export const needsApproval = (key: string): boolean =>
  (CMS_APPROVAL_SETTINGS as readonly string[]).includes(key);

/**
 * A settings value for a change: its key's schema (TRX-355), and for `emergency_numbers` a number
 * only with who verified it and when (rule 14). Answers the parsed value or the refusal.
 */
export const checkSetting = (
  key: string,
  value: unknown,
): { ok: true; value: unknown } | { ok: false; code: 'validation'; errors: ContentIssue[] } => {
  const checked = checkSettingsValue(key, value);
  if (!checked.ok) {
    const errors: ContentIssue[] =
      checked.reason === 'invalid'
        ? (checked.issues ?? []).map((i) => ({
            path: ['value', ...i.path.map(String)].join('.'),
            code: 'invalid',
            message: i.message,
          }))
        : [
            {
              path: 'key',
              code: checked.reason,
              message:
                checked.reason === 'key_not_defined'
                  ? 'This key has no defined shape yet (GAP-MOD15-20)'
                  : 'Not a settings key',
            },
          ];
    return { ok: false, code: 'validation', errors };
  }
  if (key === 'emergency_numbers') {
    const errors = (
      checked.value as { number?: string; verified_by?: unknown; verified_at?: unknown }[]
    )
      .map((entry, i) => ({ entry, i }))
      .filter(({ entry }) => entry.number && (!entry.verified_by || !entry.verified_at))
      .map(({ i }) => ({
        path: `value.${i}`,
        code: 'unverified_number',
        message: 'A number needs verified_by and verified_at',
      }));
    if (errors.length > 0) return { ok: false, code: 'validation', errors };
  }
  return { ok: true, value: checked.value };
};

/** The https hosts a redirect may send a visitor to (TRX-364); a change is a code change. */
export const REDIRECT_HOSTS = ['1minitman.com', 'apps.apple.com', 'play.google.com'] as const;
/** The domain whose subdomains are allowed too, at a label boundary. */
const OWN_DOMAIN = '1minitman.com';

/** True when an https URL goes to an allowed host: the exact host, or a subdomain of our own. */
export const isAllowedRedirectHost = (target: string): boolean => {
  if (!isHttpsUrl(target)) return false;
  const host = new URL(target).hostname;
  return (REDIRECT_HOSTS as readonly string[]).includes(host) || host.endsWith(`.${OWN_DOMAIN}`);
};

/** `redirects.from_path` CHECK [SQL]: `/` then letters, digits and `/ _ . ~ -` only. */
const isRedirectSource = (path: string): boolean =>
  path.startsWith('/') &&
  [...path].every(
    (c) =>
      (c >= 'a' && c <= 'z') ||
      (c >= 'A' && c <= 'Z') ||
      (c >= '0' && c <= '9') ||
      '/_.~-'.includes(c),
  );

/** A redirect as saved: a path on the site, a target that fits its code, never itself. */
export interface RedirectInput {
  from_path?: string;
  to_target?: string | null;
  code?: number;
}

/** The problems of a redirect (rule 13 and TRX-364); the chain rule stays the database's. */
export const redirectIssues = (redirect: Required<RedirectInput>): ContentIssue[] => {
  const issues: ContentIssue[] = [];
  if (!isInternalPath(redirect.from_path) || !isRedirectSource(redirect.from_path)) {
    issues.push({
      path: 'from_path',
      code: 'invalid_format',
      message: 'A path on the site: letters, digits and / _ . ~ -',
    });
  }
  if (redirect.code === 410) {
    if (redirect.to_target !== null) {
      issues.push({ path: 'to_target', code: 'not_allowed', message: 'A 410 has no target' });
    }
    return issues;
  }
  if (redirect.to_target === null) {
    issues.push({ path: 'to_target', code: 'required', message: 'A 301 or 302 needs a target' });
  } else if (redirect.to_target === redirect.from_path) {
    issues.push({ path: 'to_target', code: 'loop', message: 'A redirect cannot point to itself' });
  } else if (!isInternalPath(redirect.to_target) && !isAllowedRedirectHost(redirect.to_target)) {
    issues.push({
      path: 'to_target',
      code: 'host_not_allowed',
      message: `A path on the site, or https to ${REDIRECT_HOSTS.join(', ')} or a subdomain of ${OWN_DOMAIN}`,
    });
  }
  return issues;
};
