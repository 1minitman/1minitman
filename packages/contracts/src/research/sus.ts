/*
 * The System Usability Scale score (MOD-18 rule 23; P-0975; coordinator, 24 Dec 2026). The stored
 * score is only ever `research_sessions.sus_score`, a generated column; the API never computes one
 * for storage. A client preview (A35, MOD-18-ADM-03) uses this function, and the shared vector
 * below is checked against both: this function in the contracts package's tests, the generated
 * column in the database's, so the preview and the stored score cannot disagree.
 *
 * The standard scoring: odd items contribute (answer − 1), even items (5 − answer); the sum of the
 * ten is multiplied by 2.5, giving 0 to 100.
 */

/** Ten answers, each 1–5, in questionnaire order. */
export type SusAnswers = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

export const susScore = (answers: readonly number[]): number => {
  if (answers.length !== 10 || answers.some((a) => !Number.isInteger(a) || a < 1 || a > 5)) {
    throw new RangeError('SUS needs ten answers, each 1 to 5');
  }
  const sum = answers.reduce((total, a, i) => total + (i % 2 === 0 ? a - 1 : 5 - a), 0);
  return sum * 2.5;
};

/** The shared test vector: answers and the score both the preview and the database must give. */
export const SUS_TEST_VECTOR: readonly { answers: SusAnswers; score: number }[] = [
  { answers: [5, 1, 5, 1, 5, 1, 5, 1, 5, 1], score: 100 },
  { answers: [1, 5, 1, 5, 1, 5, 1, 5, 1, 5], score: 0 },
  { answers: [3, 3, 3, 3, 3, 3, 3, 3, 3, 3], score: 50 },
  { answers: [4, 2, 4, 2, 4, 2, 4, 2, 4, 2], score: 75 },
  { answers: [5, 2, 4, 1, 5, 2, 4, 1, 3, 2], score: 82.5 },
  { answers: [2, 4, 3, 5, 1, 3, 2, 4, 3, 5], score: 25 },
  { answers: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1], score: 50 },
  { answers: [5, 5, 5, 5, 5, 5, 5, 5, 5, 5], score: 50 },
];
