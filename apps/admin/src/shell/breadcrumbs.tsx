import { Link } from '@tanstack/react-router';
import { ChevronLeft } from 'lucide-react';
import { Fragment } from 'react';
import { t } from '../lib/i18n';
import type { Crumb } from './page-title';

/**
 * Group › Module › Record under the top bar (admin spec A04). Every crumb but the last is a
 * link. Below 1024 px it shortens to one link back to the parent.
 */
export const Breadcrumbs = ({ crumbs }: { crumbs: Crumb[] }) => {
  if (crumbs.length < 2) return null;
  const parent = crumbs[crumbs.length - 2];
  return (
    <nav
      aria-label={t('admin.shell.breadcrumbs')}
      className="mb-2 text-body-sm font-semibold text-fg-2"
    >
      <ol className="hidden flex-wrap items-center gap-1.5 md:flex">
        {crumbs.map((crumb, index) => (
          <Fragment key={`${index}-${crumb.label}`}>
            {index > 0 ? <li aria-hidden>›</li> : null}
            <li>
              {crumb.to && index < crumbs.length - 1 ? (
                <Link
                  to={crumb.to}
                  className="inline-flex min-h-8 items-center underline-offset-4 hover:text-fg hover:underline"
                >
                  {crumb.label}
                </Link>
              ) : (
                <span aria-current="page" className="font-bold text-fg">
                  {crumb.label}
                </span>
              )}
            </li>
          </Fragment>
        ))}
      </ol>
      {parent?.to ? (
        <Link
          to={parent.to}
          aria-label={t('admin.shell.back_to', { parent: parent.label })}
          className="-ml-2 inline-flex min-h-11 items-center gap-1 px-2 font-bold hover:text-fg md:hidden"
        >
          <ChevronLeft aria-hidden focusable={false} className="size-4" />
          {parent.label}
        </Link>
      ) : null}
    </nav>
  );
};
