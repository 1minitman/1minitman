import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import { cn } from '../lib/cn';

export interface CopyButtonProps {
  /** The text put on the clipboard. */
  value: string;
  /** Accessible name in context, from the catalogue ("Copy short id"). */
  label: string;
  /** Announced after a successful copy ("Copied"). */
  copiedLabel: string;
  className?: string;
  'data-testid'?: string;
}

const COPIED_MS = 2000;

/** An icon button that copies a value and says so to sighted and screen-reader users. */
export const CopyButton = ({ value, label, copiedLabel, className, ...rest }: CopyButtonProps) => {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  const copy = () => {
    // The Clipboard API is missing on insecure origins and can be refused: then nothing is
    // announced, rather than claiming a copy that did not happen.
    navigator.clipboard?.writeText(value).then(
      () => setCopied(true),
      () => setCopied(false),
    );
  };

  return (
    <>
      <button
        type="button"
        onClick={copy}
        aria-label={label}
        className={cn(
          'inline-flex size-8 shrink-0 items-center justify-center rounded-sm text-fg-2 hover:bg-surface hover:text-fg',
          className,
        )}
        {...rest}
      >
        {copied ? (
          <Check aria-hidden focusable={false} className="size-4" />
        ) : (
          <Copy aria-hidden focusable={false} className="size-4" />
        )}
      </button>
      <span role="status" className="sr-only">
        {copied ? copiedLabel : ''}
      </span>
    </>
  );
};
