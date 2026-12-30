import type { FieldCode } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import type { Logger } from '../../../platform/logger';
import type { AbuseRuleEvaluator } from '../../member-identity';
import { GROUPS_ENABLED_FLAG } from '../domain/groups';
import type { GroupsReads } from './groups';
import type { GroupsWriter } from './groups-create';
import { epochMicros } from './groups-invites';
import { groupMessageView, type GroupMessageRow, type GroupPublish } from './groups-messages';
import { membershipView } from './groups-membership';
import type { GroupsFlags, MembershipRow } from './groups-ports';

// The owner and admin controls (MOD-12-API-08, P-0580; rules 17–19; GAP-MOD12-05, -38; TRX-365):
// edit, delete, roles, transfer, pins and the pinned strip, each held by its definer in 0175.
// After each change a group.updated frame goes to each active member not in a blocked pair with
// the actor, carrying the receiver's own membership (TRX-034); clients re-read the detail and the
// strip on it. No new problem code: a change the group's state forbids is 409 `illegal_state`.

/** A refusal of 0175, by its message. */
export type ManageRefusal =
  | 'not found'
  | 'group role required'
  | 'stale'
  | 'illegal state'
  | 'paused by staff'
  | 'too many rules'
  | 'name contact'
  | 'pin limit';

export type ManageOutcome<T> = { ok: true; value: T } | { ok: false; refusal: ManageRefusal };

/** The fields a `PATCH` may set; a key present with null clears it. */
export interface GroupChanges {
  name?: string;
  description?: string | null;
  topic?: string;
  icon_key?: string | null;
  join_rule?: string;
  post_rule?: string;
  rules?: string[];
  status?: 'active' | 'paused';
}

/** One member's row as the group.updated frame carries it. */
export interface AudienceMember {
  userId: string;
  membership: MembershipRow;
}

export interface GroupsManageStore {
  /** `update_group()`: the new version token. */
  update(
    ownerId: string,
    groupId: string,
    expected: string,
    changes: GroupChanges,
  ): Promise<ManageOutcome<string>>;
  /** `delete_group()`: whether it was deleted now. */
  remove(ownerId: string, groupId: string): Promise<ManageOutcome<boolean>>;
  setRole(
    ownerId: string,
    groupId: string,
    userId: string,
    role: 'admin' | 'member',
  ): Promise<ManageOutcome<null>>;
  transfer(ownerId: string, groupId: string, userId: string): Promise<ManageOutcome<null>>;
  /** `set_group_message_pinned()`: whether it changed. */
  pin(
    actorId: string,
    groupId: string,
    messageId: string,
    pinned: boolean,
  ): Promise<ManageOutcome<boolean>>;
  /** The undeleted card of a group meet-up, if posted (0171): for MOD-13's cancel flow. */
  cardOf(actorId: string, groupId: string, meetupId: string): Promise<string | null>;
  pinned(memberId: string, groupId: string): Promise<ManageOutcome<GroupMessageRow[]>>;
  /** `group_update_audience()`: server-internal, the frame's recipients and their rows. */
  audience(actorId: string, groupId: string): Promise<AudienceMember[]>;
  /** The group's status, as the frame carries it (deleted included). */
  status(actorId: string, groupId: string): Promise<string | null>;
}

export interface GroupsManageDeps {
  store: GroupsManageStore;
  writer: GroupsWriter;
  reads: GroupsReads;
  flags: GroupsFlags;
  abuse: AbuseRuleEvaluator;
  publish: GroupPublish;
  logger: Logger;
}

const invalid = (path: string, code: FieldCode, message: string) =>
  new ProblemError('validation', { errors: [{ path, code, message }] });

/** The contract's answer to each refusal. */
export const manageProblemOf = (refusal: ManageRefusal): ProblemError => {
  switch (refusal) {
    case 'not found':
      return new ProblemError('not_found');
    case 'group role required':
      return new ProblemError('group_role_required');
    case 'stale':
      return new ProblemError('precondition_failed', {
        detail: 'The group changed since it was read.',
      });
    case 'illegal state':
      return new ProblemError('illegal_state', {
        detail: 'The group or member is not in a state that allows this.',
      });
    case 'too many rules':
      return invalid('rules', 'out_of_range', 'Too many rules.');
    case 'name contact':
      return invalid('name', 'contact_details', 'No contact details here');
    case 'paused by staff':
      // 0179: a pause staff set is staff's to lift (api-coordinator ruling, 16 Dec 2026).
      return new ProblemError('illegal_state', { detail: 'Paused by staff.' });
    case 'pin limit':
      return new ProblemError('illegal_state', { detail: 'Pin limit reached.' });
  }
};

const settled = <T>(outcome: ManageOutcome<T>): T => {
  if (!outcome.ok) throw manageProblemOf(outcome.refusal);
  return outcome.value;
};

type AbuseSurface = Parameters<AbuseRuleEvaluator['evaluate']>[0]['surface'];

export const createGroupsManage = (deps: GroupsManageDeps) => {
  const enabled = async (memberId: string) => {
    if (!(await deps.flags.isOn(GROUPS_ENABLED_FLAG, { userId: memberId }))) {
      throw new ProblemError('feature_disabled');
    }
  };

  /** Rules 3 and 4, as create: the name and each rule through the abuse rules. */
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

  /**
   * The group.updated fan-out: to each member of the audience, with their own membership; `only`
   * narrows it to one member (a role change). Best effort, as the message frames.
   */
  const announce = async (actorId: string, groupId: string, only?: string) => {
    try {
      const status = await deps.store.status(actorId, groupId);
      if (!status) return;
      const audience = await deps.store.audience(actorId, groupId);
      for (const member of audience) {
        if (only && member.userId !== only) continue;
        try {
          await deps.publish(member.userId, {
            type: 'group.updated',
            data: { group_id: groupId, status, membership: membershipView(member.membership) },
          });
        } catch (error) {
          deps.logger.warn('group frame not published', {
            error: error instanceof Error ? error.name : 'unknown',
          });
        }
      }
    } catch (error) {
      deps.logger.warn('group frame audience not read', {
        error: error instanceof Error ? error.name : 'unknown',
      });
    }
  };

  const detail = async (memberId: string, groupId: string) => {
    const group = await deps.reads.detail(memberId, groupId);
    return { group, version: epochMicros(group.updated_at) };
  };

  return {
    /** `GET /v1/groups/{id}` with its version (the `ETag`). */
    detail: async (memberId: string, groupId: string) => {
      await enabled(memberId);
      return detail(memberId, groupId);
    },

    update: async (ownerId: string, groupId: string, expected: string, changes: GroupChanges) => {
      await enabled(ownerId);
      const locale = await deps.writer.locale(ownerId);
      if (changes.name !== undefined) {
        await screen(ownerId, locale, 'name', 'group_name', changes.name);
      }
      for (const [index, rule] of (changes.rules ?? []).entries()) {
        await screen(ownerId, locale, `rules[${index}]`, 'group_rule', rule);
      }
      if (changes.icon_key) {
        const icons = await deps.writer.iconKeys();
        // GAP-MOD12-26: until the owner sets the list, no icon is accepted.
        if (!icons?.includes(changes.icon_key)) {
          throw invalid('icon_key', 'not_allowed', 'This icon is not available');
        }
      }
      settled(await deps.store.update(ownerId, groupId, expected, changes));
      await announce(ownerId, groupId);
      return detail(ownerId, groupId);
    },

    remove: async (ownerId: string, groupId: string) => {
      await enabled(ownerId);
      if (settled(await deps.store.remove(ownerId, groupId))) await announce(ownerId, groupId);
    },

    setRole: async (ownerId: string, groupId: string, userId: string, role: 'admin' | 'member') => {
      await enabled(ownerId);
      settled(await deps.store.setRole(ownerId, groupId, userId, role));
      await announce(ownerId, groupId, userId);
      const target = (await deps.store.audience(ownerId, groupId)).find((m) => m.userId === userId);
      if (!target) throw new ProblemError('not_found');
      return {
        user_id: userId,
        nickname: null,
        photo_url: null,
        role: target.membership.role,
        status: target.membership.status,
        joined_at: target.membership.joinedAt,
        requested_at: target.membership.requestedAt,
      };
    },

    transfer: async (ownerId: string, groupId: string, userId: string) => {
      await enabled(ownerId);
      settled(await deps.store.transfer(ownerId, groupId, userId));
      await announce(ownerId, groupId);
      return detail(ownerId, groupId);
    },

    pin: async (actorId: string, groupId: string, messageId: string, pinned: boolean) => {
      await enabled(actorId);
      if (settled(await deps.store.pin(actorId, groupId, messageId, pinned))) {
        await announce(actorId, groupId);
      }
    },

    pinned: async (memberId: string, groupId: string) => {
      await enabled(memberId);
      return { items: settled(await deps.store.pinned(memberId, groupId)).map(groupMessageView) };
    },

    /**
     * MOD-13's port for a meet-up card (GAP-MOD12-42): pin or unpin the card of `meetupId`, as
     * the meet-up's creator or the group's owner or an admin; for the cancel flow, `pinned: false`.
     * A meet-up with no card answers false.
     */
    setGroupCardPinned: async (
      groupId: string,
      input: { meetupId: string; pinned: boolean; actorId: string },
    ) => {
      const cardId = await deps.store.cardOf(input.actorId, groupId, input.meetupId);
      if (!cardId) return false;
      const changed = settled(await deps.store.pin(input.actorId, groupId, cardId, input.pinned));
      if (changed) await announce(input.actorId, groupId);
      return changed;
    },

    /**
     * P-1288 (GAP-MOD12-42): the group.updated fan-out after MOD-13's cancel has unpinned a card
     * in its own transaction (`GroupCardWrites.unpin`). Best effort, as every frame.
     */
    announceUpdated: (actorId: string, groupId: string) => announce(actorId, groupId),
  };
};

export type GroupsManage = ReturnType<typeof createGroupsManage>;
