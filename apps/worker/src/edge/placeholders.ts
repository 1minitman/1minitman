import {
  CloudflarePlaceholderError,
  CloudflareRefusedError,
  edgeTargetOf,
  isOwnedNote,
  ownedNote,
  type EdgeIpRule,
  type IpAccessRulesPort,
} from './cloudflare';
import { appEnvFromProcess } from '../config/env';
import type { SecurityEventsPort } from './security-events';

// PLACEHOLDER IP Access Rules (MOD-17-WRK-01, P-1120) until MOD-17-OPS-01 brings the owner's
// Cloudflare token. In production every call throws CloudflarePlaceholderError: `ip_rules.sync`
// then marks the due rules `not_configured` and raises one notice a day. Elsewhere an in-memory
// store for the life of the process, ids `placeholder-<rule id>`.

export const placeholderIpAccessRules = (appEnv: string): IpAccessRulesPort => {
  const rules = new Map<string, EdgeIpRule>();
  const refuseInProduction = () => {
    if (appEnv === 'production') throw new CloudflarePlaceholderError();
  };
  return {
    async listIpAccessRules() {
      refuseInProduction();
      return [...rules.values()].filter((rule) => isOwnedNote(rule.note));
    },
    async createIpAccessRule({ ruleId, cidr, mode }) {
      refuseInProduction();
      const target = edgeTargetOf(cidr);
      if (!target) throw new CloudflareRefusedError('invalid_target');
      const id = `placeholder-${ruleId}`;
      if (rules.has(id)) throw new CloudflareRefusedError('duplicate');
      rules.set(id, { id, mode, ...target, note: ownedNote(ruleId) });
      return { id };
    },
    async deleteIpAccessRule(rule) {
      refuseInProduction();
      if (!isOwnedNote(rule.note)) throw new CloudflareRefusedError('not_owned');
      rules.delete(rule.id);
    },
  };
};

const ports = new Map<string, IpAccessRulesPort>();

/**
 * The port for this process, read when each run starts: the placeholder (one store per process)
 * until the real adapter lands with `CLOUDFLARE_WAF_TOKEN` and `vendor_settings.cloudflare.zone_id`.
 */
export const ipAccessRulesFromProcess = (
  env: Record<string, string | undefined> = process.env,
): IpAccessRulesPort => {
  const appEnv = appEnvFromProcess(env);
  let port = ports.get(appEnv);
  if (!port) {
    port = placeholderIpAccessRules(appEnv);
    ports.set(appEnv, port);
  }
  return port;
};

/**
 * PLACEHOLDER security events (P-1121, `edge.import`) until MOD-17-OPS-01: in production every
 * read throws CloudflarePlaceholderError (the import then records "not configured" and stores
 * nothing); elsewhere there are no events.
 */
export const placeholderSecurityEvents = (appEnv: string): SecurityEventsPort => ({
  async listSecurityEvents() {
    if (appEnv === 'production') throw new CloudflarePlaceholderError();
    return { events: [] };
  },
});

/** The security-events port for this process, read when each run starts (as the IP rules'). */
export const securityEventsFromProcess = (
  env: Record<string, string | undefined> = process.env,
): SecurityEventsPort => placeholderSecurityEvents(appEnvFromProcess(env));
