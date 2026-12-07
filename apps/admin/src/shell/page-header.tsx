import { useQuery } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { useEffect, type ReactNode } from 'react';
import { healthQuery } from '../lib/api';
import { Breadcrumbs } from './breadcrumbs';
import { breadcrumbsFor, documentTitle, type Crumb } from './page-title';

export interface PageHeaderProps {
  /** The page's `<h1>`, also the browser tab title. */
  title: string;
  /** One line under the title. */
  description?: ReactNode;
  /** Primary and secondary actions, at the end of the header. */
  actions?: ReactNode;
  /** Replaces the crumbs worked out from the navigation (a record page adds its own). */
  crumbs?: Crumb[];
}

/**
 * The top of every page (admin spec A04): breadcrumbs, the `<h1>`, one line of description
 * and the page's actions. It also sets the tab title, with the environment outside production.
 */
export const PageHeader = ({ title, description, actions, crumbs }: PageHeaderProps) => {
  const path = useLocation({ select: (location) => location.pathname });
  const environment = useQuery(healthQuery).data?.environment;

  useEffect(() => {
    document.title = documentTitle(title, environment);
  }, [title, environment]);

  return (
    <header className="mb-8">
      <Breadcrumbs crumbs={crumbs ?? breadcrumbsFor(path)} />
      <div className="flex flex-wrap items-end gap-4">
        <div className="min-w-0 flex-1">
          <h1 tabIndex={-1} className="text-h2 outline-none md:text-h1">
            {title}
          </h1>
          {description ? (
            <p className="mt-2 max-w-3xl text-body-sm text-fg-2 md:text-body">{description}</p>
          ) : null}
        </div>
        {actions ? <div className="flex flex-wrap gap-2">{actions}</div> : null}
      </div>
    </header>
  );
};
