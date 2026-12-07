import { cn } from '../lib/cn';
import { CopyButton } from './copy-button';

export interface CodeBlockProps {
  /** The text to show: an id, a hash, JSON. */
  code: string;
  /** Accessible name of the region ("Raw audit record"). */
  label: string;
  copyLabel: string;
  copiedLabel: string;
  className?: string;
}

/** Monospace text that wraps long ids instead of scrolling sideways, with a copy button. */
export const CodeBlock = ({ code, label, copyLabel, copiedLabel, className }: CodeBlockProps) => (
  <div
    role="group"
    aria-label={label}
    className={cn('flex items-start gap-2 rounded-sm bg-sunken p-3', className)}
  >
    <pre className="min-w-0 flex-1 font-code text-caption font-medium break-all whitespace-pre-wrap">
      {code}
    </pre>
    <CopyButton value={code} label={copyLabel} copiedLabel={copiedLabel} />
  </div>
);
