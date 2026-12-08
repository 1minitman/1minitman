import type postgres from 'postgres';

// EXPLAIN checks for hot queries (MOD-00-OPS-05, REP-005, GAP-DB04-03; 1MM-DB-03 §8.1 and
// 1MM-DB-04 §12). A test records the statement a real repository function sends, loads a sized
// synthetic fixture inside a transaction that is rolled back, runs ANALYZE, and asserts on the
// plan PostgreSQL chooses: the expected index is used and no large table is read whole. Plans
// are asserted, never timings.
// Test support: imported by tests only, as `@1minitman/db/test-support`.

/** One statement as it reached the driver: the text with $n placeholders, and its values. */
export interface RecordedQuery {
  text: string;
  params: unknown[];
}

/**
 * Records every statement a pool sends, inside transactions too. Pass `instrument` to
 * `createDatabase`; call the repository function; read `queries`. The statements still run.
 */
export const recordQueries = () => {
  const queries: RecordedQuery[] = [];
  type Callable = (...args: unknown[]) => unknown;
  // postgres.js hands a transaction its own client (`begin`, `savepoint`), so those are wrapped
  // the same way: a statement sent inside a transaction is recorded like any other.
  const wrap = <T extends object>(client: T): T =>
    new Proxy(client, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver) as unknown;
        if (property === 'unsafe') {
          return (text: string, params: unknown[] = [], ...rest: unknown[]) => {
            queries.push({ text, params });
            return (value as Callable).call(target, text, params, ...rest);
          };
        }
        if (property === 'begin' || property === 'savepoint') {
          return (...args: unknown[]) => {
            const last = args.length - 1;
            const run = args[last] as (inner: object) => unknown;
            return (value as Callable).call(target, ...args.slice(0, last), (inner: object) =>
              run(wrap(inner)),
            );
          };
        }
        return value;
      },
    });
  const instrument = (sql: postgres.Sql): postgres.Sql => wrap(sql);
  return { instrument, queries };
};

/** A node of an `EXPLAIN (FORMAT JSON)` plan; only the fields the checks read. */
export interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
}

/** Every node of a plan, parents before children. */
export const planNodes = (plan: PlanNode): PlanNode[] => [
  plan,
  ...(plan.Plans ?? []).flatMap(planNodes),
];

/** The plan PostgreSQL chooses for a recorded statement, on the given connection. */
export const explain = async (
  sql: postgres.Sql | postgres.TransactionSql,
  query: RecordedQuery,
): Promise<PlanNode> => {
  // Test support only (the file name keeps it out of the no-string-built-SQL rule): the text is a
  // statement recorded from the driver, and its values stay parameters.
  const rows = await sql.unsafe(
    `EXPLAIN (FORMAT JSON) ${query.text}`,
    query.params as postgres.ParameterOrJSON<never>[],
  );
  const cell = (rows[0] as Record<string, unknown> | undefined)?.['QUERY PLAN'];
  const parsed = (typeof cell === 'string' ? JSON.parse(cell) : cell) as
    { Plan: PlanNode }[] | undefined;
  const plan = parsed?.[0]?.Plan;
  if (!plan) throw new Error('EXPLAIN returned no plan');
  return plan;
};

export interface PlanExpectation {
  /** Indexes the plan must use, by name. */
  uses: string[];
  /**
   * Tables the plan must not read with a sequential scan. A partition is reported under its own
   * name, `<table>_<suffix>`, so a relation whose name starts with a listed table and an
   * underscore counts as that table. That also catches an unrelated table named that way, which
   * errs on the side of failing.
   */
  noSeqScanOn: string[];
}

/** What a plan gets wrong against an expectation, as sentences; empty when it holds. */
export const planProblems = (plan: PlanNode, expected: PlanExpectation): string[] => {
  const nodes = planNodes(plan);
  const used = new Set(nodes.map((node) => node['Index Name']).filter(Boolean));
  const problems = expected.uses
    .filter((index) => !used.has(index))
    .map((index) => `index ${index} is not used`);
  for (const node of nodes) {
    const table = node['Relation Name'];
    if (node['Node Type'] !== 'Seq Scan' || !table) continue;
    const listed = expected.noSeqScanOn.find(
      (name) => table === name || table.startsWith(`${name}_`),
    );
    if (listed) problems.push(`sequential scan on ${table}`);
  }
  return problems;
};
