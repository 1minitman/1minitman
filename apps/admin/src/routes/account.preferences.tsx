import { Button, SegmentedControl, useDensity, useTheme } from '@1minitman/ui-web';
import { Link, createFileRoute } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import { t } from '../lib/i18n';
import { PageHeader } from '../shell/page-header';
import { useSingleKeyShortcuts } from '../shell/preferences';

// Shell-owned route (admin spec A04). Stage A holds the per-browser choices; the user menu
// and the account pages arrive with the session (MOD-00-ADM-03, A02, A03).
export const Route = createFileRoute('/account/preferences')({ component: Preferences });

const Row = ({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) => (
  <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-b py-4">
    <div className="min-w-48 flex-1">
      <h2 className="text-title">{label}</h2>
      {hint ? <p className="mt-1 text-body-sm text-fg-2">{hint}</p> : null}
    </div>
    {children}
  </div>
);

function Preferences() {
  const { theme, setTheme } = useTheme();
  const { density, setDensity } = useDensity();
  const shortcuts = useSingleKeyShortcuts();

  return (
    <>
      <PageHeader
        title={t('admin.preferences.title')}
        description={t('admin.preferences.description')}
        crumbs={[]}
      />
      <div className="max-w-2xl border-t">
        <Row label={t('admin.common.theme')}>
          <SegmentedControl
            label={t('admin.common.theme')}
            data-testid="preferences.theme"
            value={theme}
            onChange={setTheme}
            options={[
              { value: 'system', label: t('admin.common.theme_system') },
              { value: 'light', label: t('admin.common.theme_light') },
              { value: 'dark', label: t('admin.common.theme_dark') },
            ]}
          />
        </Row>
        <Row label={t('admin.common.density')}>
          <SegmentedControl
            label={t('admin.common.density')}
            data-testid="preferences.density"
            value={density}
            onChange={setDensity}
            options={[
              { value: 'comfortable', label: t('admin.common.density_comfortable') },
              { value: 'compact', label: t('admin.common.density_compact') },
            ]}
          />
        </Row>
        <Row
          label={t('admin.preferences.single_key')}
          hint={t('admin.preferences.single_key_hint')}
        >
          <SegmentedControl
            label={t('admin.preferences.single_key')}
            data-testid="preferences.single-key"
            value={shortcuts.enabled ? 'on' : 'off'}
            onChange={(value) => shortcuts.setEnabled(value === 'on')}
            options={[
              { value: 'on', label: t('admin.preferences.single_key_on') },
              { value: 'off', label: t('admin.preferences.single_key_off') },
            ]}
          />
        </Row>
        <Row label={t('admin.security.title')} hint={t('admin.security.description')}>
          <Button asChild variant="secondary">
            <Link to="/account/security" data-testid="preferences.security">
              {t('admin.security.open_page')}
            </Link>
          </Button>
        </Row>
      </div>
    </>
  );
}
