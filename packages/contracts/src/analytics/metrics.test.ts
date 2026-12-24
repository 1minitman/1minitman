import { describe, expect, test } from 'bun:test';
import { METRIC_IDS, METRICS, isMetricId, metricDefinitionKey } from './metrics';

// The metric registry (P-0957; plan §3.5, rule 17): ids once each, every key `admin.metric.<id>`,
// and only a registered id passes. The API's tests read each key's text from the catalogue.
describe('the metric registry', () => {
  test('each id once; METRIC_IDS lists them in order', () => {
    expect(new Set(METRIC_IDS).size).toBe(METRICS.length);
    expect([...METRIC_IDS]).toEqual(METRICS.map((m) => m.id));
  });

  test('a definition key is admin.metric.<id>', () => {
    for (const id of METRIC_IDS) expect(metricDefinitionKey(id)).toBe(`admin.metric.${id}`);
  });

  test('only a registered id passes (rule 17)', () => {
    expect(isMetricId('matches')).toBe(true);
    expect(isMetricId('crash_free_rate')).toBe(false);
  });
});
