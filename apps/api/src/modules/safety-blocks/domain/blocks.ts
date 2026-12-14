// Blocks (MOD-09-API-03, P-0484, TRX-277; plan §4.3 rules 9–12): the settings and the views.

/** `block.undo_seconds` [SQL]: 6; block_member() takes 0–3600 (migration 0099). */
export const UNDO_SECONDS = { fallback: 6, min: 0, max: 3600 } as const;
/** `block.rematch_hours` [SQL], [OD-02]: 48; unblock_member() takes 0–8760. */
export const REMATCH_HOURS = { fallback: 48, min: 0, max: 8760 } as const;

/**
 * A setting read from remote config, as the database function accepts it: a whole number inside
 * its bounds, else the seeded value. A malformed config row never turns a member's block into a
 * 500, and never reaches the function as a value it refuses.
 */
export const setting = (
  value: unknown,
  bounds: { fallback: number; min: number; max: number },
): number =>
  typeof value === 'number' && Number.isInteger(value) && value >= bounds.min && value <= bounds.max
    ? value
    : bounds.fallback;

/** The contract's `Block`. */
export const blockView = (block: { blockId: string; undoUntil: string }) => ({
  id: block.blockId,
  undo_until: block.undoUntil,
});

/** Rows fetched one past the page: more exist when the extra row came back. */
export const pageOf = <T>(rows: T[], limit: number) => ({
  rows: rows.slice(0, limit),
  more: rows.length > limit,
});
