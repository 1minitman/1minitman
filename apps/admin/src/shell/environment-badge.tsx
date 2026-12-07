import type { Environment } from '@1minitman/contracts';
import { cn } from '@1minitman/ui-web';
import { TriangleAlert } from 'lucide-react';
import { t, type MessageKey } from '../lib/i18n';

// Admin spec A04: production solid, staging outlined with a warning icon, dev and local
// dashed. Demo follows staging (GAP-MOD00-09). Never a coloured stripe across the screen.
const STYLE: Record<Environment, { className: string; label: MessageKey; warning?: true }> = {
  production: {
    className: 'border-inverse-bg bg-inverse-bg text-inverse-fg',
    label: 'admin.shell.env_production',
  },
  staging: { className: 'border-warning', label: 'admin.shell.env_staging', warning: true },
  demo: { className: 'border-warning', label: 'admin.shell.env_demo', warning: true },
  dev: { className: 'border-dashed border-border-strong', label: 'admin.shell.env_dev' },
  local: { className: 'border-dashed border-border-strong', label: 'admin.shell.env_local' },
};

export const EnvironmentBadge = ({ environment }: { environment: Environment | undefined }) => {
  const style = environment ? STYLE[environment] : undefined;
  const name = t(style?.label ?? 'admin.shell.env_unknown');
  return (
    <span
      data-testid="shell.environment.badge"
      data-environment={environment ?? 'unknown'}
      className={cn(
        'inline-flex h-6 shrink-0 items-center gap-1 rounded-sm border px-2 text-label uppercase',
        style?.className ?? 'border-dashed border-border-strong text-fg-2',
      )}
    >
      {style?.warning ? (
        <TriangleAlert aria-hidden focusable={false} className="size-3.5 text-warning" />
      ) : null}
      <span className="sr-only">{t('admin.shell.environment', { environment: '' })}</span>
      {name}
    </span>
  );
};
