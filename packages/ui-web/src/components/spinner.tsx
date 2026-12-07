import { LoaderCircle } from 'lucide-react';
import { cn } from '../lib/cn';

export interface SpinnerProps {
  className?: string;
}

/**
 * A loading mark for buttons and inline waits. Decorative: the control it sits in carries
 * `aria-busy` and keeps its own label (brand guide section 14, rule 4).
 */
export const Spinner = ({ className }: SpinnerProps) => (
  <LoaderCircle aria-hidden focusable={false} className={cn('size-4 animate-spinner', className)} />
);
