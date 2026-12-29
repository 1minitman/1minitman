import { StatusBadge } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, type ReactNode } from 'react';
import { BrandMark } from '../components/brand-mark';
import { healthQuery } from '../lib/api';
import { t, useCatalogue } from '../lib/i18n';
import { serviceBadge } from '../lib/service-badge';
import { MaintenanceBanner } from '../maintenance/maintenance-banner';

export interface FrameProps {
  /** The page's `<h1>`, and the tab title. */
  title: string;
  /** Under the title. */
  lead?: ReactNode;
  /** Changes with the step, so focus moves to the new title (WCAG 2.4.3). */
  step: string;
  /** Under the brand: a link back, such as L2's and L3's. */
  back?: ReactNode;
  'data-testid'?: string;
  children?: ReactNode;
}

/**
 * Every page of the web app: the brand, one column, and the service line at the foot. The
 * boards are the mobile L1 to L3 and X1 (GAP-MOD03-82), laid out in one narrow column on every
 * width.
 */
export const Frame = ({ title, lead, step, back, children, ...rest }: FrameProps) => {
  const health = useQuery(healthQuery);
  const badge = serviceBadge(health);
  const heading = useRef<HTMLHeadingElement>(null);
  // P-1254 (TRX-1028): the tab title follows a catalogue published while the page is open, as the
  // wordmark does, not only the next step's title.
  const catalogue = useCatalogue();

  useEffect(() => {
    document.title = `${title} · ${t('brand.name')}`;
  }, [title, catalogue]);
  useEffect(() => {
    heading.current?.focus();
  }, [step]);

  return (
    <main
      className="mx-auto flex min-h-dvh max-w-md flex-col gap-6 p-6"
      data-testid={rest['data-testid']}
    >
      <div className="flex items-center gap-3">
        <BrandMark className="h-10 w-auto" />
        <span className="text-h3 font-extrabold" data-testid="frame.wordmark">
          {t('brand.name')}
        </span>
      </div>
      <MaintenanceBanner />
      {back}
      <div className="flex flex-col gap-2">
        <h1 ref={heading} tabIndex={-1} className="text-h1 outline-none">
          {title}
        </h1>
        {lead ? <p className="text-fg-2">{lead}</p> : null}
      </div>
      {children}
      {/* A status message (WCAG 4.1.3): the line changes without a page load and takes no focus,
          so the region is here from the first render and its new text is announced. */}
      <div role="status" data-testid="web.status.api" className="mt-auto">
        <StatusBadge tone={badge.tone}>{t(badge.key, badge.values)}</StatusBadge>
      </div>
    </main>
  );
};
