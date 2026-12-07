import type { ReactNode } from 'react';
import { cn } from '../lib/cn';
import { CopyButton } from './copy-button';

export interface KeyValueItem {
  /** Stable key for the row. */
  id: string;
  label: string;
  value: ReactNode;
  /** Set for ids and other values an admin copies: adds a copy button. */
  copy?: { value: string; label: string };
  /** Render the value in monospace (ids, hashes, IP addresses). */
  code?: boolean;
}

export interface KeyValueListProps {
  items: KeyValueItem[];
  /** Announced after a copy ("Copied"). Needed when any item has `copy`. */
  copiedLabel?: string;
  className?: string;
}

/** A two-column definition list for detail pages and drawers. */
export const KeyValueList = ({ items, copiedLabel = '', className }: KeyValueListProps) => (
  <dl
    className={cn(
      'grid grid-cols-[minmax(6rem,10rem)_1fr] gap-x-4 gap-y-2 text-body-sm',
      className,
    )}
  >
    {items.map((item) => (
      <div key={item.id} className="contents">
        <dt className="py-1 font-semibold text-fg-2">{item.label}</dt>
        <dd className="flex min-w-0 flex-wrap items-center gap-2 font-bold">
          <span className={cn('min-w-0 break-words', item.code && 'font-code font-medium')}>
            {item.value}
          </span>
          {item.copy ? (
            <CopyButton value={item.copy.value} label={item.copy.label} copiedLabel={copiedLabel} />
          ) : null}
        </dd>
      </div>
    ))}
  </dl>
);
