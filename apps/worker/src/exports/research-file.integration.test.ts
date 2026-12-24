import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDatabase, type Database } from '@1minitman/db';
import postgres from 'postgres';
import { databaseTestsReady, migrationUrl, workerUrl } from '../platform/test-database';
import { RESEARCH_EXPORT_COLUMNS, writeResearchFile } from './research-file';

// The A35 research file on PostgreSQL, read as the worker (MOD-18-API-06b, P-0963; coordinator,
// 24 Dec 2026): one row per session and task, drafts with `completed` false and empty result
// cells, pseudonyms only, every text cell guarded against formulas. The study is this run's own
// and removed after (its tasks, participants and sessions go with it).

describe.skipIf(!databaseTestsReady)('the research export file on PostgreSQL (P-0963)', () => {
  let database: Database;
  let owner: postgres.Sql;
  let dir: string;
  let studyId = '';
  let otherId = '';
  const code = `T963-${crypto.randomUUID().slice(0, 8)}`;

  beforeAll(async () => {
    database = createDatabase({ url: workerUrl!, surface: 'worker', appEnv: 'local', max: 1 });
    owner = postgres(migrationUrl!, { max: 1 });
    dir = await mkdtemp(join(tmpdir(), 'research-export-'));
    const [study] = await owner<{ id: string }[]>`
      INSERT INTO research_studies (code, name) VALUES (${code}, 'Synthetic') RETURNING id::text AS id`;
    studyId = study!.id;
    const task = async (no: number, title: string) =>
      (
        await owner<{ id: string }[]>`
          INSERT INTO research_tasks (study_id, task_no, title, success_criteria, target_time_s)
          VALUES (${studyId}, ${no}, ${title}, 'done', 30) RETURNING id::text AS id`
      )[0]!.id;
    const t1 = await task(1, 'Sign up');
    const t2 = await task(2, '=HYPERLINK("http://example.invalid","x")');
    const session = async (pseudonym: string, completed: boolean) => {
      const [p] = await owner<{ id: string }[]>`
        INSERT INTO research_participants (study_id, pseudonym, age_band, network, incentive_minor,
                                           incentive_currency)
        VALUES (${studyId}, ${pseudonym}, '23-27', 'wifi', 500000, 'NGN') RETURNING id::text AS id`;
      const [s] = await owner<{ id: string }[]>`
        INSERT INTO research_sessions (study_id, participant_id, started_at, sus_responses,
                                       trust_score, comments, completed_at, promise_check)
        VALUES (${studyId}, ${p!.id}, '2026-12-20T10:00:00Z', '{5,1,5,1,5,1,5,1,5,1}', 9,
                'P01 said her name is Ada', ${completed ? new Date() : null}, true)
        RETURNING id::text AS id`;
      return s!.id;
    };
    const done = await session('P01', true);
    const draft = await session('P02', false);
    // Another study's session, which must stay out of this study's file.
    const [other] = await owner<{ id: string }[]>`
      INSERT INTO research_studies (code, name) VALUES (${`${code}-other`}, 'Other') RETURNING id::text AS id`;
    otherId = other!.id;
    await owner`
      INSERT INTO research_tasks (study_id, task_no, title, success_criteria)
      VALUES (${otherId}, 1, 'Other task', 'done')`;
    const [stranger] = await owner<{ id: string }[]>`
      INSERT INTO research_participants (study_id, pseudonym) VALUES (${otherId}, 'P77')
      RETURNING id::text AS id`;
    await owner`
      INSERT INTO research_sessions (study_id, participant_id, started_at)
      VALUES (${otherId}, ${stranger!.id}, now())`;
    await owner`
      INSERT INTO research_task_results (session_id, task_id, outcome, critical_error,
                                         time_on_task_s, error_count, notes)
      VALUES (${done}, ${t1}, 'success', false, 20, 0, 'a note'),
             (${done}, ${t2}, 'fail', true, 50, 2, 'another note'),
             (${draft}, ${t1}, 'partial', false, 40, 1, null)`;
  });

  afterAll(async () => {
    await owner`DELETE FROM research_studies WHERE id IN (${studyId}::uuid, ${otherId}::uuid)`;
    await owner.end();
    await database.close();
    await rm(dir, { recursive: true, force: true });
  });

  test('one row per session and task, drafts marked, pseudonyms only, text cells guarded', async () => {
    const path = join(dir, 'export.csv');
    const file = await writeResearchFile(database, path, studyId);
    const text = await readFile(path, 'utf8');
    const lines = text.trimEnd().split('\r\n');
    expect(lines[0]).toBe(RESEARCH_EXPORT_COLUMNS.join(','));
    expect(file.rowCount).toBe(4);
    expect(lines.slice(1)).toEqual([
      `${code},P01,23-27,,,wifi,2026-12-20T10:00:00Z,true,100.00,9,true,,1,Sign up,30,success,false,20,0`,
      `${code},P01,23-27,,,wifi,2026-12-20T10:00:00Z,true,100.00,9,true,,2,"'=HYPERLINK(""http://example.invalid"",""x"")",30,fail,true,50,2`,
      `${code},P02,23-27,,,wifi,2026-12-20T10:00:00Z,false,100.00,9,true,,1,Sign up,30,partial,false,40,1`,
      `${code},P02,23-27,,,wifi,2026-12-20T10:00:00Z,false,100.00,9,true,,2,"'=HYPERLINK(""http://example.invalid"",""x"")",30,,,,`,
    ]);
    // Neither the session comment nor a result note, nor the incentive, reaches the file.
    expect(text).not.toMatch(/Ada|a note|500000|NGN/);
    // Only this study: the other study's code, pseudonym and task are not in it.
    expect(text).not.toMatch(/-other|P77|Other task/);
  });
});
