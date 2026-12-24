import { describe, expect, test } from 'bun:test';
import { METRICS, METRIC_IDS, isMetricId } from '@1minitman/contracts';
import { definitionKeys, definitionText, metricDefinitions } from './definitions';

// The metric registry (P-0957; plan §3.5, rule 17): each metric once, each with its definition in
// the English catalogue, served as registered.
describe('the metric registry', () => {
  test('each id once, in the plan’s snake_case', () => {
    expect(new Set(METRIC_IDS).size).toBe(METRICS.length);
    for (const id of METRIC_IDS) expect(id).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  test('every metric has its definition text', () => {
    for (const key of definitionKeys()) {
      const text = definitionText(key);
      expect({ key, empty: text.trim() === '' || text === key }).toEqual({ key, empty: false });
    }
  });

  test('served as registered: id, area, unit, member count, source, key', () => {
    const { items } = metricDefinitions();
    expect(items.map((i) => i.id)).toEqual([...METRIC_IDS]);
    expect(items.find((i) => i.id === 'matches')).toEqual({
      id: 'matches',
      area: 'matching',
      unit: 'count',
      member_count: false,
      source: "matches.kind = 'match'",
      i18n_key: 'admin.metric.matches',
    });
  });

  test('isMetricId tells a registered id from any other (rule 17)', () => {
    expect(isMetricId('dau')).toBe(true);
    expect(isMetricId('crash_free_rate')).toBe(false);
  });
});
