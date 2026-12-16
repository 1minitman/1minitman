import type { EntitlementResolver } from '@1minitman/entitlements';
import type { FieldCode } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import type { AbuseRuleEvaluator } from '../../member-identity';
import { GROUPS_ENABLED_FLAG } from '../domain/groups';
import type { GroupsReads } from './groups';
import type { GroupsFlags } from './groups-ports';

// `POST /v1/groups` (MOD-12-API-03, P-0545; rules 2–7; TRX-330). The checks a member can act on
// come first, with the answers the contract names; `create_group()` (0144) then writes the group,
// its owner, rules and review case in one transaction, and holds the limit itself (the API's check
// is only for the answer: the definer reads `groups.own_max` and never takes it from here).

export const OWN_MAX_ENTITLEMENT = 'groups.own_max';

export interface CreateGroupInput {
  name: string;
  description?: string | undefined;
  topic: string;
  icon_key?: string | undefined;
  join_rule: 'public' | 'ask' | 'invite';
  post_rule: 'premium_plus' | 'admins';
  rules: string[];
}

export type CreateGroupResult =
  { ok: true; groupId: string } | { ok: false; refusal: 'own_limit' | 'name_contact' };

export interface GroupsWriter {
  /** The member's locale, for the abuse rules. */
  locale(memberId: string): Promise<string>;
  /** `groups.icon_keys` (TRX-101): null while the owner has not set the list. */
  iconKeys(): Promise<readonly string[] | null>;
  create(memberId: string, input: CreateGroupInput): Promise<CreateGroupResult>;
}

export interface GroupsCreateDeps {
  writer: GroupsWriter;
  reads: GroupsReads;
  flags: GroupsFlags;
  entitlements: EntitlementResolver;
  abuse: AbuseRuleEvaluator;
}

type AbuseSurface = Parameters<AbuseRuleEvaluator['evaluate']>[0]['surface'];

const invalid = (path: string, code: FieldCode, message: string) =>
  new ProblemError('validation', { errors: [{ path, code, message }] });

export const createGroupsCreate = (deps: GroupsCreateDeps) => {
  /** Rules 3 and 4: the name and each rule through the abuse rules (`contact_details` first). */
  const screen = async (
    memberId: string,
    locale: string,
    path: string,
    surface: AbuseSurface,
    text: string,
  ) => {
    const verdict = await deps.abuse.evaluate({ surface, text, locale, userId: memberId });
    if (!verdict.blocked) return;
    const contact = verdict.matches.some((match) => match.key === 'contact_details');
    throw invalid(
      path,
      contact ? 'contact_details' : 'not_allowed',
      contact ? 'No contact details here' : 'This text is not allowed',
    );
  };

  const create = async (memberId: string, input: CreateGroupInput) => {
    if (!(await deps.flags.isOn(GROUPS_ENABLED_FLAG, { userId: memberId }))) {
      throw new ProblemError('feature_disabled');
    }
    // Rule 2, for the answer: no right to own a group is the Premium upsell.
    const resolved = await deps.entitlements.resolve(memberId);
    const ownMax = (resolved?.entitlements as Record<string, unknown> | undefined)?.[
      OWN_MAX_ENTITLEMENT
    ];
    if (ownMax === 0 || ownMax === undefined || ownMax === false) {
      throw new ProblemError('entitlement', { entitlement: OWN_MAX_ENTITLEMENT, upsell: 'D15' });
    }
    const locale = await deps.writer.locale(memberId);
    await screen(memberId, locale, 'name', 'group_name', input.name);
    for (const [index, rule] of input.rules.entries()) {
      await screen(memberId, locale, `rules[${index}]`, 'group_rule', rule);
    }
    if (input.icon_key) {
      const icons = await deps.writer.iconKeys();
      // GAP-MOD12-26: until the owner sets the list, no icon is accepted.
      if (!icons?.includes(input.icon_key)) {
        throw invalid('icon_key', 'not_allowed', 'This icon is not available');
      }
    }
    const created = await deps.writer.create(memberId, input);
    if (!created.ok) {
      if (created.refusal === 'name_contact') {
        throw invalid('name', 'contact_details', 'No contact details here');
      }
      // At the limit: Gold has the highest limit (409); below it, a higher plan lifts it (403).
      if (resolved?.plan === 'gold') throw new ProblemError('own_limit_reached');
      throw new ProblemError('entitlement', { entitlement: OWN_MAX_ENTITLEMENT, upsell: 'D15' });
    }
    return deps.reads.detail(memberId, created.groupId);
  };

  return { create };
};

export type GroupsCreate = ReturnType<typeof createGroupsCreate>;
