import { cn } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, type ReactNode } from 'react';
import { healthQuery } from '../lib/api';
import { t } from '../lib/i18n';
import { BrandMark } from '../shell/brand-mark';
import { EnvironmentBadge } from '../shell/environment-badge';
import { documentTitle } from '../shell/page-title';

export interface AuthFrameProps {
  /** The page's `<h1>` and tab title. */
  title: string;
  /** Under the title. */
  lead?: ReactNode;
  /** Above the title: the setup stepper. */
  before?: ReactNode;
  /** Changes when the step inside one route changes, so focus moves to the new title. */
  step?: string;
  'data-testid'?: string;
  children?: ReactNode;
}

/**
 * The frame of the pages before sign-in (admin spec A02): no shell, the environment badge,
 * one card with the mark, and the "authorised staff only" line. On a phone the card loses
 * its border and sits at the top.
 */
export const AuthFrame = ({ title, lead, before, step, children, ...rest }: AuthFrameProps) => {
  const environment = useQuery(healthQuery).data?.environment;
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    document.title = documentTitle(title, environment);
  }, [title, environment]);

  // A new page or step: focus goes to its title, so a screen reader reads where it is.
  useEffect(() => {
    heading.current?.focus();
  }, [step]);

  return (
    <div className="flex min-h-dvh flex-col items-center bg-bg text-fg sm:justify-center sm:p-6">
      {/* P-1181: the badge and the closing line sit in the page's banner and contentinfo
          landmarks (axe `region`); the markup changes, the look does not. */}
      <header className="flex w-full justify-end p-4 sm:absolute sm:top-0 sm:right-0">
        <EnvironmentBadge environment={environment} />
      </header>
      <main
        data-testid={rest['data-testid']}
        className={cn(
          'flex w-full max-w-100 flex-col gap-4.5 px-6 pb-8',
          'sm:rounded-sm sm:border sm:p-8',
        )}
      >
        <div className="flex items-center gap-3">
          <BrandMark className="h-8 w-auto" />
          <span className="text-title">1minitman</span>
          <span className="text-label text-fg-2 uppercase">{t('admin.auth.console_tag')}</span>
        </div>
        {before}
        <div>
          <h1 ref={heading} tabIndex={-1} className="text-h2 outline-none">
            {title}
          </h1>
          {lead ? <p className="mt-2 text-body-sm text-fg-2">{lead}</p> : null}
        </div>
        {children}
      </main>
      <footer className="px-6 pb-6 text-center text-caption text-fg-2 sm:mt-4 sm:pb-0">
        <p>{t('admin.auth.footer')}</p>
      </footer>
    </div>
  );
};

/** A text-styled button or link inside the auth pages. */
export const linkClass =
  'rounded-sm text-body-sm font-bold underline underline-offset-2 hover:no-underline';
