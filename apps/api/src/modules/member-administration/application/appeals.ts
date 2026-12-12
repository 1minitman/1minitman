import { codePointLength } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import {
  appealUntil,
  appealWindowOpen,
  DEFAULT_RESTRICTED_APPEAL_TEXT_MAX,
  positiveInt,
} from '../domain/standing';
import { appealSlaHours, appealWindowDays } from './standing';
import type { AppealRow, StandingStore } from './standing-ports';

// `POST /v1/appeals` (MOD-05-API-07, rule 19 [OD-28], [OD-35]): one appeal per sanction, only for
// the member's own sanction, inside `appeals.window_days`; it opens an `appeal` case due within
// `appeals.sla_hours`. The appeal text is not run through the abuse-rule text filter: no
// `applies_to` surface covers appeals yet (GAP-MOD05-06); a person reads every appeal.

export interface AppealServiceDeps {
  store: StandingStore;
  now?: () => Date;
}

export const createAppealService = ({ store, now = () => new Date() }: AppealServiceDeps) => ({
  submit: (memberId: string, body: { restriction_id: string; text: string }): Promise<AppealRow> =>
    store.inTransaction(memberId, async (tx) => {
      const restriction = await tx.restriction(body.restriction_id);
      if (!restriction) throw new ProblemError('not_found');
      // The first appeal stands; the client re-reads it from `GET /v1/me/account-status`.
      if (await tx.appealOf(restriction.id)) throw new ProblemError('already_requested');
      const windowDays = await appealWindowDays(tx);
      if (!appealWindowOpen(restriction.created_at, windowDays, now())) {
        throw new ProblemError('window_closed', {
          until: appealUntil(restriction.created_at, windowDays).toISOString(),
        });
      }
      // AS1 asks less of a restricted member than H6 does of a suspended or banned one (the
      // column allows 1500); the limit is `appeals.restricted_text_max`.
      if (restriction.kind === 'restricted') {
        const max = positiveInt(
          await tx.config('appeals.restricted_text_max'),
          DEFAULT_RESTRICTED_APPEAL_TEXT_MAX,
        );
        // Code points, as `char_length` and the client count them (an emoji is one).
        if (codePointLength(body.text) > max) {
          throw new ProblemError('validation', {
            errors: [{ path: 'text', code: 'too_long', message: `At most ${max} characters.` }],
          });
        }
      }
      const appeal = await tx.insertAppeal(restriction.id, body.text, await appealSlaHours(tx));
      // A concurrent appeal of the same sanction committed first (UNIQUE restriction_id).
      if (!appeal) throw new ProblemError('already_requested');
      return appeal;
    }),
});

export type AppealService = ReturnType<typeof createAppealService>;
