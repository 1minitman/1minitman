import { describe, expect, test } from 'bun:test';
import { planNodes, planProblems, type PlanNode } from './test-explain';

// The plan reader of the EXPLAIN checks (MOD-00-OPS-05). The checks themselves sit with the
// queries they guard, in the module that owns them.
const indexScan: PlanNode = {
  'Node Type': 'Limit',
  Plans: [
    {
      'Node Type': 'Nested Loop',
      Plans: [
        { 'Node Type': 'Index Scan', 'Relation Name': 'admin_sessions', 'Index Name': 'a_pkey' },
        { 'Node Type': 'Seq Scan', 'Relation Name': 'remote_config' },
      ],
    },
  ],
};

describe('planProblems', () => {
  test('walks every node of the plan', () => {
    expect(planNodes(indexScan).map((node) => node['Node Type'])).toEqual([
      'Limit',
      'Nested Loop',
      'Index Scan',
      'Seq Scan',
    ]);
  });
  test('a plan that uses the index and scans no listed table holds', () => {
    expect(planProblems(indexScan, { uses: ['a_pkey'], noSeqScanOn: ['admin_sessions'] })).toEqual(
      [],
    );
  });
  test('a missing index and a sequential scan of a listed table are both reported', () => {
    expect(
      planProblems(indexScan, { uses: ['b_key'], noSeqScanOn: ['remote_config', 'users'] }),
    ).toEqual(['index b_key is not used', 'sequential scan on remote_config']);
  });
  test('a sequential scan of a partition counts as a scan of its table', () => {
    const partitioned: PlanNode = {
      'Node Type': 'Append',
      Plans: [
        { 'Node Type': 'Seq Scan', 'Relation Name': 'messages_2026_11' },
        { 'Node Type': 'Seq Scan', 'Relation Name': 'messages_2026_12' },
        { 'Node Type': 'Seq Scan', 'Relation Name': 'message_reads' },
      ],
    };
    expect(planProblems(partitioned, { uses: [], noSeqScanOn: ['messages'] })).toEqual([
      'sequential scan on messages_2026_11',
      'sequential scan on messages_2026_12',
    ]);
  });
});
