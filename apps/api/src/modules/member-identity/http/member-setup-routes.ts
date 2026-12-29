import type { AppLocale, LocationRequestSchema } from '@1minitman/contracts';
import {
  consentRoute,
  legalDocumentRoute,
  locationRoute,
  nicknameRoute,
  ONBOARDING_MEMBER_STATUSES,
} from '@1minitman/contracts/routes';
import type { z } from '@hono/zod-openapi';
import { currentMember, type MemberGuards } from '../../../platform/auth';
import { ProblemError } from '../../../platform/errors';
import type { Router } from '../../../platform/http/router';
import { clientIp, rateLimit, type RateLimits } from '../../../platform/rate-limit';
import type { LocationInput, MemberSetup } from '../application/member-setup';

/** What the 03c routes need; without `setup` every call answers 503 after its guard. */
export interface MemberSetupRoutesDeps {
  guards: MemberGuards;
  setup?: MemberSetup;
  /** `member.location` on `PUT /v1/me/location` (P-1032, migration 0301). */
  rateLimits: RateLimits;
}

const toLocation = (body: z.infer<typeof LocationRequestSchema>): LocationInput =>
  body.source === 'gps'
    ? {
        source: 'gps',
        latitude: body.latitude,
        longitude: body.longitude,
        preciseOk: body.precise_ok,
        inviteCode: body.invite_code ?? null,
      }
    : { source: 'city', cityId: body.city_id, inviteCode: body.invite_code ?? null };

const IP = /^[0-9a-fA-F:.]{2,45}$/;

/** `PUT /v1/me/nickname`, `PUT /v1/me/location`, `POST /v1/consents`, `GET /v1/legal/{kind}`. */
export const mountMemberSetupRoutes = (router: Router, deps: MemberSetupRoutesDeps): Router => {
  const need = () => {
    if (!deps.setup) throw new ProblemError('dependency_unavailable');
    return deps.setup;
  };
  router.on(
    'PUT',
    '/me/nickname',
    deps.guards.requireMember({ allow: ONBOARDING_MEMBER_STATUSES }),
  );
  router.on(
    'PUT',
    '/me/location',
    deps.guards.requireMember({ allow: ONBOARDING_MEMBER_STATUSES }),
  );
  // 20 saves an hour per member (P-1032, TRX-808), after the guard so the member is the subject.
  router.on('PUT', '/me/location', rateLimit(deps.rateLimits, 'member.location'));
  router.on('POST', '/consents', deps.guards.requireMember({ allow: ONBOARDING_MEMBER_STATUSES }));

  router.openapi(nicknameRoute, async (c) => {
    const setup = need();
    await setup.setNickname(currentMember(c), c.req.valid('json').nickname);
    return c.body(null, 204);
  });

  router.openapi(locationRoute, async (c) => {
    const setup = need();
    const { city } = await setup.setLocation(currentMember(c), toLocation(c.req.valid('json')));
    return c.json(
      {
        city: city ? { id: city.id, name: city.name, country: city.country } : null,
        market_status: city?.marketStatus ?? null,
      },
      200,
    );
  });

  router.openapi(consentRoute, async (c) => {
    const setup = need();
    const body = c.req.valid('json');
    const ip = clientIp(c);
    const saved = await setup.recordConsent(currentMember(c), {
      kind: body.kind,
      action: body.action,
      documentId: body.document_id ?? null,
      version: body.version ?? null,
      screenCode: body.screen_code,
      textHash: body.text_hash ?? null,
      ip: IP.test(ip) ? ip : null,
      userAgent: c.req.header('user-agent')?.slice(0, 512) ?? null,
    });
    return c.json(saved, 201);
  });

  router.openapi(legalDocumentRoute, async (c) => {
    const setup = need();
    const { kind } = c.req.valid('param');
    const { locale, version } = c.req.valid('query');
    const document = await setup.readLegal(kind, locale ?? 'en', version);
    return c.json(
      {
        id: document.id,
        kind: kind,
        locale: document.locale as AppLocale,
        version: document.version,
        title: document.title,
        short_version_md: document.shortVersionMd,
        body_md: document.bodyMd,
        status: document.status,
        published_at: document.publishedAt?.toISOString() ?? null,
        effective_at: document.effectiveAt?.toISOString() ?? null,
        is_material_change: document.isMaterialChange,
        reaccept_from: document.reacceptFrom?.toISOString() ?? null,
        change_summary: document.changeSummary,
      },
      200,
    );
  });

  return router;
};
