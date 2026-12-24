import { afterAll, describe, expect, test } from 'bun:test';
import { SUS_TEST_VECTOR } from '@1minitman/contracts';
import postgres from 'postgres';

// MOD-18 rule 23 (P-0975): the stored SUS score is only the database's generated column
// (`research_sessions.sus_score`), and it gives every score of the shared vector, the same vector
// the client preview's formula is checked against (`packages/contracts/src/research/sus.test.ts`).
// One session per vector row, in a transaction that is rolled back.

const url = process.env.DATABASE_MIGRATION_URL;
class Rollback extends Error {}

describe.skipIf(!url)('the SUS generated column against the shared vector (rule 23)', () => {
  const owner = postgres(url ?? '', { max: 1, onnotice: () => {} });
  afterAll(() => owner.end());

  test('rule 23: the generated column gives the shared vector’s scores', async () => {
    const scores: { answers: readonly number[]; score: number }[] = [];
    try {
      await owner.begin(async (tx) => {
        const [study] = await tx<{ id: string }[]>`
          INSERT INTO research_studies (code, name)
          VALUES (${`T0975-${crypto.randomUUID().slice(0, 8)}`}, 'Synthetic')
          RETURNING id::text AS id`;
        for (const [i, row] of SUS_TEST_VECTOR.entries()) {
          const [participant] = await tx<{ id: string }[]>`
            INSERT INTO research_participants (study_id, pseudonym)
            VALUES (${study!.id}, ${`P${String(i + 1).padStart(2, '0')}`})
            RETURNING id::text AS id`;
          const [session] = await tx<{ score: string }[]>`
            INSERT INTO research_sessions (study_id, participant_id, started_at, sus_responses)
            VALUES (${study!.id}, ${participant!.id}, now(), ${`{${row.answers.join(',')}}`}::smallint[])
            RETURNING sus_score::text AS score`;
          scores.push({ answers: row.answers, score: Number(session!.score) });
        }
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) throw error;
    }
    expect(scores).toEqual(SUS_TEST_VECTOR.map(({ answers, score }) => ({ answers, score })));
  });

  test('rule 23: the score cannot be written; only the answers are', async () => {
    let code = 'ok';
    try {
      await owner.begin(async (tx) => {
        await tx`UPDATE research_sessions SET sus_score = 1 WHERE false`;
      });
    } catch (error) {
      code = (error as { code?: string }).code ?? String(error);
    }
    // 428C9: a generated column cannot be assigned.
    expect(code).toBe('428C9');
  });
});
