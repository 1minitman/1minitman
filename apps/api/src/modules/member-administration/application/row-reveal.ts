import type { RowRevealStore, RowReveals } from './member-360-ports';

/*
 * The row-level reveal (MOD-05-API-03a; plan §4.1, §4.3 rules 2, 3 and 7). On the same endpoint
 * and pipeline as the member's own fields (`users.pii.read`, reason, step-up): a device's
 * `last_ip`, or a consent record's `ip` and `user_agent`. The store checks scope, that the row is
 * the member's, writes `member.pii.reveal` naming the fields and the row, and reads the window,
 * all in one transaction; this answers with the values and until when they show.
 */
export const createRowReveals = ({
  store,
  now = () => new Date(),
}: {
  store: RowRevealStore;
  now?: () => Date;
}): RowReveals => ({
  async reveal(input) {
    const outcome = await store.reveal(input);
    if (!outcome.ok) return outcome;
    const { target, fields } = input.request;
    return {
      ok: true,
      value: {
        member_id: input.memberId,
        fields: Object.fromEntries(fields.map((field) => [field, outcome.values[field] ?? null])),
        target,
        reveal_until: new Date(now().getTime() + outcome.seconds * 1000).toISOString(),
      },
    };
  },
});
