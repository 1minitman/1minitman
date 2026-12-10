// The one read of GET /public/v1/config per page, shared by every component script that needs it
// (W04 language switcher, W06 banner): a module is loaded once, so the promise below is too.
import { PUBLIC_API_URL } from 'astro:env/client';
import { loadConfig, type SiteConfig } from './site-config';

/** Browser storage, or undefined where it is blocked (reading it can throw). */
export function browserStorage(name: 'localStorage' | 'sessionStorage'): Storage | undefined {
  try {
    return window[name];
  } catch {
    return undefined;
  }
}

let pending: Promise<SiteConfig | null> | undefined;

/**
 * The config, from the API or else the copy kept from the last read. A plain fetch, not the
 * typed client: that one brings the contract's validation library, which tries eval (refused by
 * the policy) and would add 90 KB to every page. The answer is checked by readConfig instead.
 */
export function siteConfig(): Promise<SiteConfig | null> {
  pending ??= loadConfig(async () => {
    const response = await fetch(new URL('/public/v1/config', PUBLIC_API_URL), {
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`config: ${response.status}`);
    return response.json();
  }, browserStorage('localStorage'));
  return pending;
}
