import { useEffect, useState, type ReactNode } from 'react';
import { cn } from '../lib/cn';

/** How long a load may take before a skeleton appears, so fast loads do not flash. */
export const SKELETON_DELAY_MS = 300;

export interface SkeletonProps {
  /** Size and shape: give it the dimensions of the thing it stands in for. */
  className?: string;
}

/** One placeholder block. The pulse stops under reduced motion (styles.css). */
export const Skeleton = ({ className }: SkeletonProps) => (
  <div aria-hidden className={cn('animate-skeleton rounded-sm bg-sunken', className)} />
);

/** True once `active` has stayed true for `delayMs`. */
export const useDelayed = (active: boolean, delayMs = SKELETON_DELAY_MS) => {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => setShown(true), delayMs);
    return () => {
      clearTimeout(timer);
      setShown(false);
    };
  }, [active, delayMs]);
  return active && shown;
};

export interface LoadingRegionProps {
  loading: boolean;
  /** Accessible name while loading, from the catalogue ("Loading members"). */
  label: string;
  /** The skeleton, laid out like the real content. */
  skeleton: ReactNode;
  delayMs?: number;
  children: ReactNode;
}

/**
 * Shows `children`, or after 300 ms of loading the matching skeleton (admin spec section 1.5).
 * The content is marked busy from the first moment, so assistive technology knows at once.
 *
 * P-1080 (TRX-856): a live region announces its text, not its name, so the label is also put
 * in as visually hidden text when the skeleton appears; a load that ends inside 300 ms stays
 * silent. The busy marker sits on the content, not on the live region, because a busy live
 * region holds back its announcements.
 */
export const LoadingRegion = ({
  loading,
  label,
  skeleton,
  delayMs = SKELETON_DELAY_MS,
  children,
}: LoadingRegionProps) => {
  const showSkeleton = useDelayed(loading, delayMs);
  if (!loading) return <>{children}</>;
  return (
    <div role="status" aria-label={label}>
      {showSkeleton ? <span className="sr-only">{label}</span> : null}
      <div aria-busy="true">{showSkeleton ? skeleton : null}</div>
    </div>
  );
};
