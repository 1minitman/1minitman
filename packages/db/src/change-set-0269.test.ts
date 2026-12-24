import { afterAll, describe, expect, test } from 'bun:test';
import postgres from 'postgres';
import { databaseReady } from './test-env';

// Migration 0269 (P-0954, TRX-729; TRX-090; coordinator, 24 Dec 2026): the research time target and
// session observations, and v_research_summary over completed sessions, SUS and trust once per
// session. Rows are written in a transaction that is always rolled back, so no other suite sees them.
const url = process.env.DATABASE_MIGRATION_URL;
const ready = databaseReady({ DATABASE_MIGRATION_URL: url });

class Rollback {
  constructor(readonly value: unknown) {}
}

describe.skipIf(!ready)('0269 · research targets and the scorecard (P-0954)', () => {
  const migrator = postgres(url ?? '', { max: 1, onnotice: () => {} });
  afterAll(() => migrator.end());

  const rolledBack = async <T>(fn: (tx: postgres.TransactionSql) => Promise<T>): Promise<T> => {
    try {
      await migrator.begin(async (tx) => {
        throw new Rollback(await fn(tx));
      });
    } catch (e) {
      if (e instanceof Rollback) return e.value as T;
      throw e;
    }
    throw new Error('unreachable');
  };

  /** All-best SUS answers (score 100) and all-worst (score 0), from the SUS formula. */
  const BEST = '{5,1,5,1,5,1,5,1,5,1}';
  const WORST = '{1,5,1,5,1,5,1,5,1,5}';
  const MID = '{3,3,3,3,3,3,3,3,3,3}'; // 50

  test('the scorecard counts completed sessions once each: a draft and an uneven result count do not move it', async () => {
    const seen = await rolledBack(async (tx) => {
      const code = `T0269-${crypto.randomUUID().slice(0, 8)}`;
      const [study] = await tx<{ id: string }[]>`
        INSERT INTO research_studies (code, name) VALUES (${code}, 'Synthetic') RETURNING id::text AS id`;
      const task = async (no: number) =>
        (
          await tx<{ id: string }[]>`
            INSERT INTO research_tasks (study_id, task_no, title, success_criteria, target_time_s)
            VALUES (${study!.id}, ${no}, ${`Task ${no}`}, 'done', 30) RETURNING id::text AS id`
        )[0]!.id;
      const [t1, t2] = [await task(1), await task(2)];
      const session = async (
        p: string,
        sus: string,
        trust: number,
        completed: boolean,
        results: [string, 'success' | 'fail', boolean][],
      ) => {
        const [participant] = await tx<{ id: string }[]>`
          INSERT INTO research_participants (study_id, pseudonym) VALUES (${study!.id}, ${p})
          RETURNING id::text AS id`;
        const [s] = await tx<{ id: string }[]>`
          INSERT INTO research_sessions (study_id, participant_id, started_at, sus_responses,
                                         trust_score, completed_at, promise_check, explains_spec)
          VALUES (${study!.id}, ${participant!.id}, now(), ${sus}::smallint[], ${trust},
                  ${completed ? new Date() : null}, true, false)
          RETURNING id::text AS id`;
        for (const [taskId, outcome, critical] of results) {
          await tx`
            INSERT INTO research_task_results (session_id, task_id, outcome, critical_error)
            VALUES (${s!.id}, ${taskId}, ${outcome}::task_outcome_t, ${critical})`;
        }
      };
      // Completed: P01 100 / trust 10, both tasks succeed; P02 0 / trust 4, one success and one
      // critical error. P03 50 / trust 7 completed with one result only (uneven, as a legacy row).
      // P04 is a draft: 100 / trust 10 and two successes, which must not count.
      await session('P01', BEST, 10, true, [
        [t1, 'success', false],
        [t2, 'success', false],
      ]);
      await session('P02', WORST, 4, true, [
        [t1, 'success', false],
        [t2, 'success', true],
      ]);
      await session('P03', MID, 7, true, [[t1, 'fail', false]]);
      await session('P04', BEST, 10, false, [
        [t1, 'success', false],
        [t2, 'success', false],
      ]);
      const [row] = await tx<Record<string, string>[]>`
        SELECT sessions::text, mean_sus::text, mean_trust::text, task_success_rate::text
          FROM v_research_summary WHERE code = ${code}`;
      return row;
    });
    // By hand, over P01–P03: sessions 3; SUS (100 + 0 + 50) / 3 = 50.0; trust (10 + 4 + 7) / 3 = 7.0;
    // task success: 3 successes without a critical error of 5 results = 0.600.
    expect(seen).toEqual({
      sessions: '3',
      mean_sus: '50.0',
      mean_trust: '7.0',
      task_success_rate: '0.600',
    });
  });

  test('the new columns hold their checks, and the view keeps its columns and grants', async () => {
    const seen = await rolledBack(async (tx) => {
      const [study] = await tx<{ id: string }[]>`
        INSERT INTO research_studies (code, name)
        VALUES (${`T0269-${crypto.randomUUID().slice(0, 8)}`}, 'Synthetic') RETURNING id::text AS id`;
      let refused = '';
      try {
        await tx.savepoint(
          (sp) =>
            sp`INSERT INTO research_tasks (study_id, task_no, title, success_criteria, target_time_s)
             VALUES (${study!.id}, 1, 'Zero', 'done', 0)`,
        );
      } catch (e) {
        refused = (e as { code?: string }).code ?? '';
      }
      const columns = await tx<{ name: string; type: string }[]>`
        SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type
          FROM pg_attribute a WHERE a.attrelid = 'v_research_summary'::regclass AND a.attnum > 0
         ORDER BY a.attnum`;
      const [grants] = await tx<{ api: boolean; readonly: boolean }[]>`
        SELECT has_table_privilege('app_api', 'v_research_summary', 'SELECT') AS api,
               has_table_privilege('app_readonly', 'v_research_summary', 'SELECT') AS readonly`;
      return { refused, columns: columns.map((c) => `${c.name} ${c.type}`), grants };
    });
    expect(seen).toEqual({
      refused: '23514',
      columns: [
        'study_id uuid',
        'code text',
        'sessions bigint',
        'mean_sus numeric',
        'target_sus numeric(5,2)',
        'mean_trust numeric',
        'target_trust numeric(4,2)',
        'task_success_rate numeric',
        'target_task_success numeric(4,3)',
      ],
      grants: { api: false, readonly: true },
    });
  });
});
