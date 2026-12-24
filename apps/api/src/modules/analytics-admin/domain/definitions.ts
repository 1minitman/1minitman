import { METRICS, metricDefinitionKey, type AdminMetricDefinitions } from '@1minitman/contracts';
import { translate, type MessageKey } from '@1minitman/i18n';

// The metric registry as `GET /admin/v1/analytics/definitions` serves it (MOD-18-API-03, P-0957;
// plan §3.5, rule 17). Each key is typed as a catalogue key, so a metric without its definition
// text does not compile; the test also reads each one.

/** The definition key of every metric, as a catalogue key. */
export const definitionKeys = (): MessageKey[] =>
  METRICS.map((m) => metricDefinitionKey(m.id) satisfies MessageKey);

export const metricDefinitions = (): AdminMetricDefinitions => ({
  items: METRICS.map((m) => ({
    id: m.id,
    area: m.area,
    unit: m.unit,
    member_count: m.memberCount,
    source: m.source,
    i18n_key: metricDefinitionKey(m.id),
  })),
});

/** The English text of a definition (tests, and any server-side use). */
export const definitionText = (key: MessageKey): string => translate('en', key);
