import {
  ToastProvider,
  useDensity,
  useTheme,
  type DensitySetting,
  type ThemeSetting,
} from '@1minitman/ui-web';
import { Field, Select } from '@1minitman/ui-web';
import { t } from '../lib/i18n';
import { DataDisplaySection } from './data-display';
import { DialogsSection } from './dialogs';
import { FormsSection } from './forms';
import { FoundationsSection } from './foundations';
import { MediaSection } from './media';
import { TableSection } from './table';

const SECTIONS = [
  ['foundations', 'admin.design.foundations'],
  ['table', 'admin.design.table_filters'],
  ['forms', 'admin.design.drawer_forms'],
  ['dialogs', 'admin.design.dialogs_feedback'],
  ['display', 'admin.design.data_display'],
  ['media', 'admin.design.media_states'],
] as const;

const THEMES = [
  ['system', 'admin.common.theme_system'],
  ['light', 'admin.common.theme_light'],
  ['dark', 'admin.common.theme_dark'],
] as const;
const DENSITIES = [
  ['comfortable', 'admin.common.density_comfortable'],
  ['compact', 'admin.common.density_compact'],
] as const;

export const DesignGallery = () => {
  const { theme, setTheme } = useTheme();
  const { density, setDensity } = useDensity();

  return (
    <ToastProvider
      labels={{ region: t('admin.common.notifications'), dismiss: t('admin.common.dismiss') }}
    >
      <div className="mx-auto flex max-w-6xl flex-col gap-10" data-route="apps/admin /_design">
        <header className="flex flex-wrap items-end gap-4">
          <div className="min-w-0 flex-1">
            <h1 className="text-h1">{t('admin.design.title')}</h1>
            <p className="mt-2 text-fg-2">{t('admin.design.intro')}</p>
          </div>
          <Field label={t('admin.common.theme')} className="w-40">
            {(control) => (
              <Select
                {...control}
                data-testid="design.theme.select"
                value={theme}
                onChange={(event) => setTheme(event.target.value as ThemeSetting)}
              >
                {THEMES.map(([value, key]) => (
                  <option key={value} value={value}>
                    {t(key)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
          <Field label={t('admin.common.density')} className="w-44">
            {(control) => (
              <Select
                {...control}
                data-testid="design.density.select"
                value={density}
                onChange={(event) => setDensity(event.target.value as DensitySetting)}
              >
                {DENSITIES.map(([value, key]) => (
                  <option key={value} value={value}>
                    {t(key)}
                  </option>
                ))}
              </Select>
            )}
          </Field>
        </header>
        <nav aria-label={t('admin.design.sections')}>
          <ul className="flex flex-wrap gap-x-4 gap-y-2 text-body-sm font-semibold">
            {SECTIONS.map(([id, key]) => (
              <li key={id}>
                <a
                  href={`#${id}`}
                  className="inline-flex min-h-6 items-center underline underline-offset-4"
                >
                  {t(key)}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <FoundationsSection />
        <TableSection />
        <FormsSection />
        <DialogsSection />
        <DataDisplaySection />
        <MediaSection />
      </div>
    </ToastProvider>
  );
};
