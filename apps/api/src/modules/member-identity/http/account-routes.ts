import {
  logoutOthersRoute,
  logoutRoute,
  meEntitlementsRoute,
  mePasswordRoute,
  meRoute,
  meSessionDeleteRoute,
  meSessionsDeleteOthersRoute,
  meSessionsListRoute,
  meSettingsGetRoute,
  meSettingsPutRoute,
  LIVE_MEMBER_STATUSES,
} from '@1minitman/contracts/routes';
import type { EntitlementResolver } from '@1minitman/entitlements';
import type { Context } from 'hono';
import { currentMember, type MemberGuards } from '../../../platform/auth/member';
import { setETag } from '../../../platform/concurrency/if-match';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import type { PasswordChange } from '../infrastructure/password-change';
import type { SignOut } from '../infrastructure/sign-out';
import type { AccountRepository } from '../infrastructure/account-repository';
import { NO_UNREAD, type UnreadCounts } from '../infrastructure/unread-counts';
import { clearOnSignOut, type WebSessionOptions } from './web-session';

/** What the account routes need; without them (no database or tokens) every route answers 503. */
export interface AccountRoutesDeps {
  guards: MemberGuards;
  repository?: AccountRepository;
  entitlements?: EntitlementResolver;
  signOut?: SignOut;
  passwordChange?: PasswordChange;
  /** The web app's cookie session: sign-out clears its refresh cookie (MOD-03-API-09). */
  web?: WebSessionOptions;
  /**
   * MOD-04-API-01: the profile, media slots, prompts summary and upgrade progress `GET /v1/me`
   * adds (plan §4.1). Absent, those blocks answer empty.
   */
  profile?: { readOwn(memberId: string): Promise<OwnProfileBlocks> };
  /**
   * MOD-07's D2 status `GET /v1/me` adds (GAP-MOD07-41, P-0729), passed in as the profile is so
   * this module does not import discovery. Absent: `online` and no note.
   */
  status?: { own(memberId: string): Promise<OwnStatus> };
  /** P-0882 (TRX-035): the tab badges' counts. Absent: every count 0. */
  unread?: UnreadCounts;
  /**
   * P-1030 (TRX-806): run once a settings save that changed `show_active_status` has committed,
   * never inside it: the live presence follows at once (discovery's presence writer, passed in so
   * this module does not import discovery).
   */
  activeStatusSaved?: (memberId: string, shown: boolean) => Promise<void>;
}

/** The member's own D2 status in `GET /v1/me`. */
export interface OwnStatus {
  presence_pref: 'online' | 'away' | 'dnd' | 'invisible';
  status_note: string | null;
}

const NO_STATUS: OwnStatus = { presence_pref: 'online', status_note: null };

/** The blocks of `GET /v1/me` that MOD-04 owns. */
export interface OwnProfileBlocks {
  profile: { version: number } | null;
  media: unknown[];
  prompts: { count: number; positions: number[] };
  upgrade_progress: { premium: string[]; gold: string[] };
}

const NO_PROFILE: OwnProfileBlocks = {
  profile: null,
  media: [],
  prompts: { count: 0, positions: [] },
  upgrade_progress: { premium: [], gold: [] },
};

const need = <T>(dep: T | undefined): T => {
  if (!dep) throw new ProblemError('dependency_unavailable');
  return dep;
};

/** A member with no row (deleted meanwhile) is no longer signed in. */
const found = <T>(value: T | null): T => {
  if (value === null) throw new ProblemError('unauthenticated');
  return value;
};

/** Every account status but `deleted` (GAP-MOD03-75). */
export const ANY_LIVE_STATUS = LIVE_MEMBER_STATUSES;

/** `GET /v1/me`, entitlements, settings, sessions, sign-out and password (MOD-03-API-08). */
export const mountAccountRoutes = (router: Router, deps: AccountRoutesDeps): Router => {
  // GAP-MOD03-75: `GET /v1/me` and the sign-out and session routes take every status but
  // deleted (onboarding resumes, H6 and AS5 read `/me`, signing out always works); entitlements,
  // settings and the password change take the default (active, restricted).
  const member = deps.guards.requireMember();
  const anyStatus = deps.guards.requireMember({ allow: ANY_LIVE_STATUS });
  router.use('/me', anyStatus);
  for (const path of ['/me/sessions', '/me/sessions/*', '/auth/logout', '/auth/logout-others']) {
    router.use(path, anyStatus);
  }
  for (const path of ['/me/entitlements', '/me/settings', '/me/password']) {
    router.use(path, member);
  }
  router.use('/me/password', deps.guards.requireRecentAuth());

  router.openapi(meRoute, async (c) => {
    const memberId = currentMember(c).memberId;
    const me = found(await need(deps.repository).me(memberId));
    const [blocks, status, unread] = await Promise.all([
      deps.profile ? deps.profile.readOwn(memberId) : NO_PROFILE,
      deps.status ? deps.status.own(memberId) : NO_STATUS,
      deps.unread ? deps.unread.counts(memberId) : NO_UNREAD,
    ]);
    // The profile's version is the `ETag` a `PATCH /v1/me/profile` sends back (rule 1).
    if (blocks.profile) setETag(c, String(blocks.profile.version));
    // The media slots carry short-lived signed URLs (P-0407): never cached past their expiry.
    c.header('Cache-Control', 'no-store');
    return c.json({ ...me, ...blocks, ...status, unread } as never, 200);
  });

  router.openapi(meEntitlementsRoute, async (c) => {
    const resolved = found(await need(deps.entitlements).resolve(currentMember(c).memberId));
    return c.json(
      {
        role: resolved.role,
        plan: resolved.plan,
        is_verified: resolved.isVerified,
        is_restricted: resolved.isRestricted,
        entitlements: resolved.entitlements,
      },
      200,
    );
  });

  router.openapi(meSettingsGetRoute, async (c) => {
    const settings = found(await need(deps.repository).settings(currentMember(c).memberId));
    return c.json(settings as never, 200);
  });

  router.openapi(meSettingsPutRoute, async (c) => {
    const change = c.req.valid('json');
    const memberId = currentMember(c).memberId;
    const repository = need(deps.repository);
    // P-1030: the value before the save, read only when the body names the switch.
    const before =
      deps.activeStatusSaved && change.show_active_status !== undefined
        ? await repository.settings(memberId)
        : null;
    const settings = found(await repository.updateSettings(memberId, change));
    if (before && before.show_active_status !== settings.show_active_status) {
      await deps.activeStatusSaved?.(memberId, settings.show_active_status === true);
    }
    return c.json(settings as never, 200);
  });

  router.openapi(meSessionsListRoute, async (c) => {
    const principal = currentMember(c);
    const items = await need(deps.repository).sessions(principal.memberId, principal.sessionId);
    return c.json({ items } as never, 200);
  });

  router.openapi(meSessionDeleteRoute, async (c) => {
    const { id } = c.req.valid('param');
    const ended = await need(deps.signOut).end(currentMember(c), { kind: 'one', sessionId: id });
    if (!ended) throw new ProblemError('not_found');
    return c.body(null, 204);
  });

  const others = async (c: Context<AppEnv>) => {
    await need(deps.signOut).end(currentMember(c), { kind: 'others' });
    return c.body(null, 204);
  };
  router.openapi(meSessionsDeleteOthersRoute, others);
  router.openapi(logoutOthersRoute, others);

  router.openapi(mePasswordRoute, async (c) => {
    const body = c.req.valid('json');
    await need(deps.passwordChange).change(currentMember(c), {
      currentPassword: body.current_password,
      newPassword: body.new_password,
      signOutOthers: body.sign_out_others,
    });
    return c.body(null, 204);
  });

  router.openapi(logoutRoute, async (c) => {
    await need(deps.signOut).end(currentMember(c), { kind: 'this' });
    clearOnSignOut(c, deps.web);
    return c.body(null, 204);
  });
  return router;
};
