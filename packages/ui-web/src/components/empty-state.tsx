import type { ReactNode } from 'react';
import { cn } from '../lib/cn';

export interface EmptyStateProps {
  title: string;
  /** One line that names the active filters or says what will appear here. */
  body?: ReactNode;
  /** Up to two actions (buttons or links). */
  actions?: ReactNode;
  /** Optional Ink-on-Paper line art from the cast. Never a member photo. */
  illustration?: ReactNode;
  /** Heading level, so the state fits the page outline. */
  headingLevel?: 2 | 3 | 4;
  className?: string;
}

export const EmptyState = ({
  title,
  body,
  actions,
  illustration,
  headingLevel = 2,
  className,
}: EmptyStateProps) => {
  const Heading = `h${headingLevel}` as const;
  return (
    <div className={cn('flex flex-col items-center gap-3 px-6 py-12 text-center', className)}>
      {illustration}
      <Heading className="text-h3">{title}</Heading>
      {body ? <p className="max-w-md text-body-sm text-fg-2">{body}</p> : null}
      {actions ? <div className="flex flex-wrap justify-center gap-2">{actions}</div> : null}
    </div>
  );
};
