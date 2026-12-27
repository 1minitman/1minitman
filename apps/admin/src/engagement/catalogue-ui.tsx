import { Notice } from '@1minitman/ui-web';
import { Link } from '@tanstack/react-router';
import { t } from '../lib/i18n';
import { CATALOGUE_KINDS, KIND_TITLE, type CatalogueKind } from '../lib/catalogues';
import type { Crumb } from '../shell/page-title';

// The parts the A24d list and the A24e item share (MOD-02-ADM-03a).

/** "Engagement › Catalogues ›" then the page's own crumbs, as on A24d and A24e. */
export const catalogueCrumbs = (...rest: Crumb[]): Crumb[] => [
  { label: t('admin.nav.group_engagement'), to: '/engagement/catalogues' },
  { label: t('admin.catalogues.title'), to: '/engagement/catalogues' },
  ...rest,
];

/** The kinds as links, the current one marked; Tuning and Spotlight wait (GAP-MOD02-112). */
export const KindTabs = ({ current }: { current: CatalogueKind }) => (
  <nav
    aria-label={t('admin.catalogues.kinds_label')}
    className="mb-4"
    data-testid="catalogues.kinds"
  >
    <ul className="flex flex-wrap gap-2">
      {CATALOGUE_KINDS.map((kind) => (
        <li key={kind}>
          <Link
            to="/engagement/catalogues/$kind"
            params={{ kind }}
            aria-current={kind === current ? 'page' : undefined}
            className={
              kind === current
                ? 'inline-flex min-h-10 items-center rounded-sm bg-inverse-bg px-3 font-semibold text-inverse-fg'
                : // P-1080 (TRX-856): the control border (3:1), not the divider colour.
                  'inline-flex min-h-10 items-center rounded-sm border border-border-strong px-3 font-semibold'
            }
          >
            {t(KIND_TITLE[kind])}
          </Link>
        </li>
      ))}
    </ul>
  </nav>
);

export const UnknownKind = () => <Notice tone="error" title={t('admin.catalogues.unknown_kind')} />;
