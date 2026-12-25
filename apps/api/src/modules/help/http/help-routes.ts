import {
  HELP_VOTE_MEMBER_STATUSES,
  helpArticleRoute,
  helpArticlesRoute,
  helpCategoriesRoute,
  helpVoteRoute,
} from '@1minitman/contracts/routes';
import { createHash } from 'node:crypto';
import { createMiddleware } from 'hono/factory';
import { bearerToken, type MemberGuards } from '../../../platform/auth/member';
import { ProblemError } from '../../../platform/errors';
import type { AppEnv } from '../../../platform/http/context';
import type { Router } from '../../../platform/http/router';
import { createCursorCodec } from '../../../platform/pagination';
import type { HelpStore } from '../infrastructure/help-store';

// `/v1/help` (MOD-14-API-01, P-0540; MOD-14 plan §4.1, rules 1, 3; TRX-325). The reads are public;
// the vote takes a member token when there is one (it must then be valid), and a visitor's
// `visit_id` otherwise (DEC-039), kept only as its SHA-256.

export interface HelpRoutesDeps {
  guards: MemberGuards;
  /** Absent (documents, other modules' tests): every route answers 503. */
  store?: HelpStore;
  /** `help.page_size`, read per request (P-1007); else HELP_PAGE_SIZE. */
  pageSize?: () => number;
}

/** Articles per page: the search folds accents without an index, so a page stays small. */
export const HELP_PAGE_SIZE = 20;
/** P-1007 (TRX-783): admin-managed within 1..100; the constant is the fallback. */
export const HELP_PAGE_SETTINGS = {
  'help.page_size': { fallback: HELP_PAGE_SIZE, min: 1, max: 100 },
} as const;

const codec = createCursorCodec({ list: 'member.help_articles', sort: 'slug', kind: 'text' });

const words = (q: string | undefined) =>
  (q ?? '')
    .split(/\s+/)
    .map((word) => word.trim())
    .filter((word) => word.length > 0)
    .slice(0, 8);

export const mountHelpRoutes = (router: Router, deps: HelpRoutesDeps): Router => {
  const need = (): HelpStore => {
    if (!deps.store) throw new ProblemError('dependency_unavailable');
    return deps.store;
  };
  // A suspended or banned member may vote too (GAP-MOD14-64, P-0784): they read without a guard.
  const member = deps.guards.requireMember({ allow: HELP_VOTE_MEMBER_STATUSES });
  // A token, when sent, is checked as on any member route; without one the caller is a visitor.
  const maybeMember = createMiddleware<AppEnv>(async (c, next) =>
    bearerToken(c.req.header('authorization')) ? member(c, next) : next(),
  );
  router.use('/help/articles/:slug/vote', maybeMember);

  router.openapi(helpCategoriesRoute, async (c) =>
    c.json({ items: await need().categories() }, 200),
  );

  router.openapi(helpArticlesRoute, async (c) => {
    const query = c.req.valid('query');
    const position = codec.decode(query.cursor);
    const size = deps.pageSize?.() ?? HELP_PAGE_SIZE;
    const rows = await need().list(
      {
        locale: query.locale,
        words: words(query.q),
        ...(query.category ? { categoryKey: query.category } : {}),
        ...(query.popular ? { popular: query.popular === 'true' } : {}),
        ...(position ? { after: { slug: position.key } } : {}),
      },
      size,
    );
    const page = rows.slice(0, size);
    const last = page.at(-1);
    return c.json(
      {
        items: page.map(({ id: _id, ...item }) => item),
        next_cursor:
          rows.length > size && last
            ? codec.encode({ key: last.slug, id: last.id, toward: 'next' })
            : null,
      } as never,
      200,
    );
  });

  router.openapi(helpArticleRoute, async (c) => {
    const article = await need().get(c.req.valid('param').slug, c.req.valid('query').locale);
    if (!article) throw new ProblemError('not_found');
    return c.json(article as never, 200);
  });

  router.openapi(helpVoteRoute, async (c) => {
    const { slug } = c.req.valid('param');
    const body = c.req.valid('json');
    const signedIn = c.get('member');
    if (!signedIn && !body.visit_id) {
      throw new ProblemError('validation', {
        errors: [
          { path: 'visit_id', code: 'required', message: 'A visitor’s vote needs visit_id' },
        ],
      });
    }
    const voter = signedIn
      ? { memberId: signedIn.memberId }
      : { visitHash: createHash('sha256').update(body.visit_id!).digest() };
    const found = await need().vote(voter, slug, c.req.valid('query').locale, {
      helpful: body.helpful,
      openedChat: body.opened_chat,
    });
    if (!found) throw new ProblemError('not_found');
    return c.body(null, 204);
  });

  return router;
};
