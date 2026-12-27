import {
  CloudflareRefusedError,
  CloudflareUnavailableError,
  edgeTargetOf,
  isOwnedNote,
  ownedNote,
  type EdgeIpRule,
  type IpAccessRulesPort,
} from './cloudflare';

// Test support (P-1120): a Cloudflare IP Access Rules stand-in that records every call. It holds
// rules we do not own (a hand-made rule), takes a hand delete, fails the next call of a kind, can be
// unreachable, and has a rule limit. Never imported by `main.ts`.

export type FakeFailure =
  'rate_limited' | 'server' | 'duplicate' | 'limit_reached' | 'unauthorized' | 'timeout';

export interface FakeCloudflare extends IpAccessRulesPort {
  /** Every call: `list`, `create:<rule id>`, `delete:<edge id>`. */
  calls: string[];
  /** Every rule at the edge, ours and not. */
  rules: Map<string, EdgeIpRule>;
  /** While set, every call fails as unreachable. */
  unreachable: boolean;
  /** The most rules the zone holds. */
  limit: number;
  /** The next create fails so. */
  failNext(kind: FakeFailure): void;
  /** A rule someone made by hand at Cloudflare (not ours unless the note says so). */
  addForeign(rule: Omit<EdgeIpRule, 'id'>): EdgeIpRule;
  /** Someone deletes a rule at Cloudflare by hand. */
  handDelete(id: string): void;
  /** Our rules for one of our ids. */
  ownedFor(ruleId: string): EdgeIpRule[];
}

export const fakeCloudflare = (): FakeCloudflare => {
  let next = 0;
  const failures: FakeFailure[] = [];
  const nextId = () => `cf-${(next += 1).toString().padStart(4, '0')}`;
  const fail = (kind: FakeFailure): never => {
    if (kind === 'duplicate' || kind === 'limit_reached' || kind === 'unauthorized') {
      throw new CloudflareRefusedError(kind);
    }
    throw new CloudflareUnavailableError(kind, kind === 'rate_limited' ? 30 : undefined);
  };
  const reachable = () => {
    if (fake.unreachable) throw new CloudflareUnavailableError('unreachable');
  };
  const fake: FakeCloudflare = {
    calls: [],
    rules: new Map(),
    unreachable: false,
    limit: 1000,
    failNext(kind) {
      failures.push(kind);
    },
    addForeign(rule) {
      const made = { ...rule, id: nextId() };
      fake.rules.set(made.id, made);
      return made;
    },
    handDelete(id) {
      fake.rules.delete(id);
    },
    ownedFor(ruleId) {
      return [...fake.rules.values()].filter((rule) => rule.note === ownedNote(ruleId));
    },
    async listIpAccessRules() {
      fake.calls.push('list');
      reachable();
      return [...fake.rules.values()].filter((rule) => isOwnedNote(rule.note));
    },
    async createIpAccessRule({ ruleId, cidr, mode }) {
      fake.calls.push(`create:${ruleId}`);
      reachable();
      const failure = failures.shift();
      if (failure === 'duplicate') {
        // Cloudflare already holds it (a run that raced this one): made, then refused.
        const id = nextId();
        fake.rules.set(id, { id, mode, ...edgeTargetOf(cidr)!, note: ownedNote(ruleId) });
        fail(failure);
      }
      if (failure) fail(failure);
      if (fake.rules.size >= fake.limit) throw new CloudflareRefusedError('limit_reached');
      const target = edgeTargetOf(cidr);
      if (!target) throw new CloudflareRefusedError('invalid_target');
      const id = nextId();
      fake.rules.set(id, { id, mode, ...target, note: ownedNote(ruleId) });
      return { id };
    },
    async deleteIpAccessRule(rule) {
      fake.calls.push(`delete:${rule.id}`);
      reachable();
      if (!isOwnedNote(rule.note)) throw new CloudflareRefusedError('not_owned');
      fake.rules.delete(rule.id);
    },
  };
  return fake;
};
