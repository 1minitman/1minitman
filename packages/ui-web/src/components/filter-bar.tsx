import { Search, SlidersHorizontal, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { cn } from '../lib/cn';
import { Button } from './button';
import { Dialog } from './dialog';
import { TextInput } from './input';

/** Search waits this long after the last keystroke, and needs this many characters (admin spec section 1.4). */
export const SEARCH_DEBOUNCE_MS = 300;
export const SEARCH_MIN_CHARACTERS = 2;

export interface FilterChip {
  /** The URL parameter this chip stands for. */
  id: string;
  /** "Country: Nigeria" */
  label: string;
  /** "Remove filter Country: Nigeria" */
  removeLabel: string;
}

export interface FilterBarProps {
  /** Accessible name of the search landmark ("Filter members"). */
  label: string;
  search?: {
    /** The committed value, from the URL. */
    value: string;
    /** Called 300 ms after typing stops, with '' or at least two characters. */
    onChange: (value: string) => void;
    label: string;
    /** Says which fields are searched ("Search name, short id, phone or email"). */
    placeholder: string;
    /** Exact identifiers may be shorter than two characters: return true to search at once. */
    isExactIdentifier?: (value: string) => boolean;
  };
  /** The active filters. Every one is a URL parameter, so the view can be shared. */
  chips: FilterChip[];
  onRemoveChip: (id: string) => void;
  /** Clears every filter and the search. Shown when there is something to clear. */
  onClearAll: () => void;
  /** The rest of the filters, in a dialog. */
  moreFilters?: {
    title: string;
    content: ReactNode;
    /** The dialog's actions (Apply, Reset). */
    footer?: ReactNode;
  };
  /** "Save view" and other actions at the end of the bar. */
  actions?: ReactNode;
  labels: {
    moreFilters: string;
    clearAll: string;
    closeMoreFilters: string;
  };
  className?: string;
}

/** Search, filter chips, "More filters" and "Clear all" (admin spec A01). Fully controlled. */
export const FilterBar = ({
  label,
  search,
  chips,
  onRemoveChip,
  onClearAll,
  moreFilters,
  actions,
  labels,
  className,
}: FilterBarProps) => {
  const [draft, setDraft] = useState(search?.value ?? '');
  const [sheetOpen, setSheetOpen] = useState(false);
  const committed = useRef(search?.value ?? '');
  // P-1108 (TRX-882): the debounced write calls the newest `onChange`, never the one of the
  // render that started the wait, which can hold filters the URL no longer has.
  const latestSearch = useRef(search);
  useEffect(() => {
    latestSearch.current = search;
  });
  const searchId = useId();

  // The URL can change the value from outside (Clear all, back button, a saved view).
  useEffect(() => {
    const value = search?.value ?? '';
    if (value !== committed.current) {
      committed.current = value;
      setDraft(value);
    }
  }, [search?.value]);

  useEffect(() => {
    if (!search) return;
    const value = draft.trim();
    if (value === committed.current) return;
    const allowed =
      value === '' ||
      value.length >= SEARCH_MIN_CHARACTERS ||
      search.isExactIdentifier?.(value) === true;
    if (!allowed) return;
    const timer = setTimeout(() => {
      // The URL may have taken this value meanwhile (Clear all, back): nothing to write.
      if (value === committed.current) return;
      committed.current = value;
      latestSearch.current?.onChange(value);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
    // Only the typed text restarts the wait; the callbacks may be new functions every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);

  const hasAnything = chips.length > 0 || draft !== '';

  return (
    <div
      role="search"
      aria-label={label}
      className={cn('flex flex-wrap items-center gap-2', className)}
    >
      {search ? (
        <TextInput
          id={searchId}
          type="search"
          aria-label={search.label}
          placeholder={search.placeholder}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          leading={<Search aria-hidden focusable={false} className="size-4 shrink-0 text-fg-2" />}
          frameClassName="w-full sm:w-80"
        />
      ) : null}
      {chips.map((chip) => (
        <button
          key={chip.id}
          type="button"
          aria-label={chip.removeLabel}
          onClick={() => onRemoveChip(chip.id)}
          className="inline-flex min-h-8 items-center gap-1 rounded-sm border border-border-strong px-2 text-caption font-bold hover:bg-surface"
        >
          {chip.label}
          <X aria-hidden focusable={false} className="size-4" />
        </button>
      ))}
      {moreFilters ? (
        <>
          <Button variant="secondary" size="compact" onClick={() => setSheetOpen(true)}>
            <SlidersHorizontal aria-hidden focusable={false} className="size-4" />
            {labels.moreFilters}
          </Button>
          <Dialog
            open={sheetOpen}
            onOpenChange={setSheetOpen}
            title={moreFilters.title}
            closeLabel={labels.closeMoreFilters}
            footer={moreFilters.footer}
          >
            {moreFilters.content}
          </Dialog>
        </>
      ) : null}
      {hasAnything ? (
        <Button
          variant="ghost"
          size="compact"
          onClick={() => {
            // P-1108: Clear all writes the URL itself; an emptied draft schedules no search write
            // of its own, which could land after it and bring back a filter it took off.
            committed.current = '';
            setDraft('');
            onClearAll();
          }}
        >
          {labels.clearAll}
        </Button>
      ) : null}
      {actions ? <div className="ml-auto flex flex-wrap gap-2">{actions}</div> : null}
    </div>
  );
};
