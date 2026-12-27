import { WafUnavailableError, type WafReader, type WafSnapshot } from '../application/ports';

// PLACEHOLDER (MOD-17-API-06, P-1120): the WAF reader until MOD-17-OPS-01 brings the owner's
// Cloudflare token. In production it answers as Cloudflare not configured, so the page shows the
// last known status or `unknown` (rule 18); elsewhere it gives a fixed free-plan snapshot.

export const PLACEHOLDER_WAF_SNAPSHOT: WafSnapshot = {
  plan: 'free',
  settings: [
    { key: 'security_level', value: 'medium' },
    { key: 'browser_check', value: 'on' },
  ],
  rules: [
    {
      kind: 'managed',
      id: 'placeholder-managed',
      name: 'Cloudflare Free Managed Ruleset',
      enabled: true,
      action: 'block',
    },
  ],
  usage: [
    { kind: 'custom', used: 0, limit: 5 },
    { kind: 'rate', used: 0, limit: 1 },
  ],
};

export const placeholderWafReader = (appEnv: string): WafReader => ({
  async wafStatus() {
    if (appEnv === 'production') throw new WafUnavailableError('not_configured');
    return structuredClone(PLACEHOLDER_WAF_SNAPSHOT);
  },
});

/** The reader for this process: the placeholder until the real adapter lands (MOD-17-OPS-01). */
export const wafReaderFromProcess = (appEnv: string): WafReader => placeholderWafReader(appEnv);
