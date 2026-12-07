import type { ReactNode } from 'react';
import { cn } from '../lib/cn';

/** The four tier identities of the brand tokens (`tier-*`). */
export type Tier = 'basic' | 'black-badge' | 'premium' | 'gold';

export interface TierBadgeProps {
  tier: Tier;
  /** The plan name, always written (the ring colour is never the only signal). */
  children: ReactNode;
  className?: string;
}

// Tier colours appear only on the ring. Basic is dashed, and its grey is never used for text.
const RING: Record<Tier, string> = {
  basic: 'border-2 border-dashed border-tier-basic',
  'black-badge': 'border-[length:var(--tier-ring-width)] border-tier-black-badge',
  premium: 'border-[length:var(--tier-ring-width)] border-tier-premium',
  gold: 'border-[length:var(--tier-ring-width)] border-tier-gold',
};

export const TierBadge = ({ tier, children, className }: TierBadgeProps) => (
  <span
    data-tier={tier}
    className={cn(
      'inline-flex items-center gap-2 text-caption font-bold whitespace-nowrap text-fg',
      className,
    )}
  >
    <span aria-hidden className={cn('size-4 shrink-0 rounded-full', RING[tier])} />
    {children}
  </span>
);
