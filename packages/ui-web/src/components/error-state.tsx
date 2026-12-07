import { CircleAlert, RotateCcw } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../lib/cn';
import { Button } from './button';
import { CopyButton } from './copy-button';

export interface ErrorStateProps {
  /** What failed ("Members didn't load"). */
  title: string;
  /** The catalogue message for the problem's reason: what happened and how to fix it. */
  message: ReactNode;
  /** The request id from the problem document, shown so support can find the request. */
  requestId?: string;
  labels: {
    /** "Request id" */
    requestId: string;
    /** "Copy request id" */
    copyRequestId: string;
    /** "Copied" */
    copied: string;
    /** "Try again" */
    retry: string;
  };
  onRetry?: () => void;
  headingLevel?: 2 | 3 | 4;
  className?: string;
}

/** The inline error panel of every list, detail and form (admin spec section 1.5). */
export const ErrorState = ({
  title,
  message,
  requestId,
  labels,
  onRetry,
  headingLevel = 2,
  className,
}: ErrorStateProps) => {
  const Heading = `h${headingLevel}` as const;
  return (
    <div
      role="alert"
      className={cn('flex flex-col items-center gap-3 px-6 py-12 text-center', className)}
    >
      <CircleAlert aria-hidden focusable={false} className="size-8 text-error" />
      <Heading className="text-h3">{title}</Heading>
      <p className="max-w-md text-body-sm text-fg-2">{message}</p>
      {requestId ? (
        <p className="flex items-center gap-1 text-body-sm text-fg-2">
          {labels.requestId}{' '}
          <span className="font-code text-caption font-medium text-fg">{requestId}</span>
          <CopyButton value={requestId} label={labels.copyRequestId} copiedLabel={labels.copied} />
        </p>
      ) : null}
      {onRetry ? (
        <Button variant="secondary" onClick={onRetry}>
          <RotateCcw aria-hidden focusable={false} className="size-4" />
          {labels.retry}
        </Button>
      ) : null}
    </div>
  );
};
