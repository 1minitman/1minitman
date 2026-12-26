import { codePointLength } from '@1minitman/contracts';
import { ProblemError } from '../../../platform/errors';
import {
  appealUntil,
  appealWindowOpen,
  DEFAULT_RESTRICTED_APPEAL_TEXT_MAX,
  positiveInt,
} from '../domain/standing';
import { appealSlaHours, appealWindowDays } from './standing';
import type { AppealRow, StandingStore, StandingTx } from './standing-ports';

// `POST /v1/appeals` (MOD-05-API-07, rule 19 [OD-28], [OD-35]): one appeal per sanction, only for
// the member's own sanction, inside `appeals.window_days`; it opens an `appeal` case due within
// `appeals.sla_hours`. The appeal text is not run through the abuse-rule text filter: no
// `applies_to` surface covers appeals yet (GAP-MOD05-06); a person reads every appeal.

export interface AppealServiceDeps {
  store: StandingStore;
  now?: () => Date;
}

/**
 * What `POST /v1/appeals` takes: exactly one target (the contract refuses anything else), the
 * text, and optional evidence (MOD-09-API-05, P-0502).
 */
export interface AppealInput {
  restriction_id?: string;
  moderation_action_id?: string;
  text: string;
  evidence_media_ids?: string[];
}

/**
 * The evidence an appeal may carry (P-0502, GAP-MOD04-27): the member's own live `evidence`,
 * processed, at most `appeals.evidence_max` files. 503 while that key is not set.
 */
const checkEvidence = async (tx: StandingTx, ids: readonly string[]): Promise<void> => {
  if (ids.length === 0) return;
  const max = positiveInt(await tx.config('appeals.evidence_max'), 0);
  if (max === 0) {
    throw new ProblemError(
      'dependency_unavailable',
      {
        detail: 'appeal evidence is not set up yet (appeals.evidence_max)',
      },
      { expected: true },
    );
  }
  if (ids.length > max) {
    throw new ProblemError('validation', {
      errors: [{ path: 'evidence_media_ids', code: 'too_long', message: `At most ${max} files.` }],
    });
  }
  const own = await tx.ownEvidence(ids);
  if (own.length !== ids.length) throw new ProblemError('not_found');
  if (own.some((media) => media.status !== 'active')) throw new ProblemError('media_not_ready');
};

export const createAppealService = ({ store, now = () => new Date() }: AppealServiceDeps) => ({
  submit: (memberId: string, body: AppealInput): Promise<AppealRow> =>
    store.inTransaction(memberId, async (tx) => {
      const evidence = [...new Set(body.evidence_media_ids ?? [])];
      if (body.moderation_action_id !== undefined) {
        return appealWarning(tx, body.moderation_action_id, body.text, evidence, now());
      }
      const restriction = await tx.restriction(body.restriction_id ?? '');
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
      await checkEvidence(tx, evidence);
      const appeal = await tx.insertAppeal(restriction.id, body.text, await appealSlaHours(tx));
      // A concurrent appeal of the same sanction committed first (UNIQUE restriction_id).
      if (!appeal) throw new ProblemError('already_requested');
      await tx.attachEvidence(appeal.public_ref, evidence);
      return appeal;
    }),
});

/** An appeal of a warning (P-0502, GAP-MOD09-03): the same window and one appeal per warning. */
const appealWarning = async (
  tx: StandingTx,
  actionId: string,
  text: string,
  evidence: readonly string[],
  at: Date,
): Promise<AppealRow> => {
  const warning = await tx.warning(actionId);
  if (!warning) throw new ProblemError('not_found');
  if (await tx.appealOfAction(warning.id)) throw new ProblemError('already_requested');
  const windowDays = await appealWindowDays(tx);
  if (!appealWindowOpen(warning.created_at, windowDays, at)) {
    throw new ProblemError('window_closed', {
      until: appealUntil(warning.created_at, windowDays).toISOString(),
    });
  }
  await checkEvidence(tx, evidence);
  const appeal = await tx.insertActionAppeal(warning.id, text, await appealSlaHours(tx));
  if (!appeal) throw new ProblemError('already_requested');
  await tx.attachEvidence(appeal.public_ref, evidence);
  return appeal;
};

export type AppealService = ReturnType<typeof createAppealService>;
