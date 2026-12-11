import { StatusBadge } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, type ReactNode } from 'react';
import { BrandMark } from '../components/brand-mark';
import { healthQuery } from '../lib/api';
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
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    document.title = `${title} · 1minitman`;
  }, [title]);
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
        <span className="text-[20px] font-extrabold tracking-[-0.04em]">1minitman</span>
      </div>
      <MaintenanceBanner />
      {back}
      <div className="flex flex-col gap-2">
        <h1
          ref={heading}
          tabIndex={-1}
          className="text-[32px] leading-[38px] font-extrabold tracking-[-0.03em] outline-none"
        >
          {title}
        </h1>
        {lead ? <p className="text-fg-2">{lead}</p> : null}
      </div>
      {children}
      {/* A status message (WCAG 4.1.3): the line changes without a page load and takes no focus,
          so the region is here from the first render and its new text is announced. */}
      <div role="status" data-testid="web.status.api" className="mt-auto">
        {health.isPending ? (
          <StatusBadge>Checking the service</StatusBadge>
        ) : health.isError ? (
          <StatusBadge tone="error">Service not reachable</StatusBadge>
        ) : (
          <StatusBadge tone="success">Service running · {health.data.environment}</StatusBadge>
        )}
      </div>
    </main>
  );
};
