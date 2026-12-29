import type { Database } from '@1minitman/db';
import type { MemberScope } from '../application/member-actions-ports';
import { memberInScope } from './member-scope';

/**
 * Rule 2 for one member: the scopes the admin holds `permission` in, against the member's country
 * and city. False for an unknown or erased member. P-1043 (TRX-819): delegates to the shared
 * `memberInScope`, so a member with `deleted_at` set counts as erased here too, not only one
 * with `status = 'deleted'`.
 */
export const postgresMemberScope = (database: Database): MemberScope => ({
  inScope: (adminId, permission, memberId) =>
    memberInScope(database, adminId, permission, memberId),
});
