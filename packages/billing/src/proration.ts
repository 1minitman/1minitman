// Proration for a web upgrade (MOD-10-API-04b, P-0516; rule 7; TRX-079, GAP-MOD10-10 decided):
// the credit is the current price times the unused share of the period, measured in seconds and
// rounded half up to the cent; the new price is charged in full less that credit, and the new
// period starts at the payment. The plan's worked example is the fixture: $9.75 − $1.67 = $8.08.

export interface ProrationInput {
  currentPriceUsdCents: number;
  newPriceUsdCents: number;
  periodStart: Date;
  periodEnd: Date;
  at: Date;
}

export interface Proration {
  /** The unused part of the current plan, credited against the new price. */
  creditUsdCents: number;
  /** What is charged now. */
  dueUsdCents: number;
}

export const prorate = (input: ProrationInput): Proration => {
  const period = Math.floor((input.periodEnd.getTime() - input.periodStart.getTime()) / 1000);
  const unused = Math.floor((input.periodEnd.getTime() - input.at.getTime()) / 1000);
  const share = period > 0 ? Math.min(Math.max(unused, 0), period) : 0;
  // Integers throughout: cents × seconds, then rounded half up on the division.
  const credit =
    period > 0 ? Math.floor((input.currentPriceUsdCents * share * 2 + period) / (2 * period)) : 0;
  const creditUsdCents = Math.min(credit, input.newPriceUsdCents);
  return { creditUsdCents, dueUsdCents: input.newPriceUsdCents - creditUsdCents };
};
