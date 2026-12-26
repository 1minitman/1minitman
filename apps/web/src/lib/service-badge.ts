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
  return {
    key: 'web.status.running',
    tone: 'success',
    values: { environment: health.data.environment },
  };
};
