import type { MessageKey } from '@1minitman/i18n';

/**
 * The service line at the foot of every page (P-1090, W-2): the catalogue key, tone and values of
 * its badge for the state of `GET /health`.
 */
export interface ServiceBadge {
  key: MessageKey;
  tone: 'neutral' | 'error' | 'success';
  values?: Record<string, string>;
}

export interface HealthState {
  isPending: boolean;
  isError: boolean;
  data?: { environment: string } | undefined;
}

export const serviceBadge = (health: HealthState): ServiceBadge => {
  if (health.isPending) return { key: 'web.status.checking', tone: 'neutral' };
  if (health.isError || !health.data) return { key: 'web.status.unreachable', tone: 'error' };
  // The contract's `environment` is a string. An answer that breaks it is a fault, so it is
  // thrown for the error boundary, as rendering it did before the badge came from the catalogue
  // (e2e errors.spec and a11y.spec rely on it), rather than shown as "[object Object]".
  const environment: unknown = health.data.environment;
  if (typeof environment !== 'string') {
    throw new TypeError('GET /health: environment is not a string');
  }
  return { key: 'web.status.running', tone: 'success', values: { environment } };
};
