import type { AdminSearchItem } from '@1minitman/contracts';
import { Spinner, cn } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { Link, useNavigate } from '@tanstack/react-router';
import { Search } from 'lucide-react';
import { forwardRef, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
  internalLink,
  looksLikeIdentifier,
  moveActive,
  searchStateAfter,
  searchTerm,
  type SearchState,
  searchTypeLabel,
} from '../lib/console-shell';
import { t } from '../lib/i18n';
import { problemOf } from '../lib/problem';
import { searchQuery } from './console-queries';

// The global search (admin spec A04, board A-A04b): a field in the top bar, "/" to reach it, and
// a list box of results grouped by type from `GET /search` (GAP-MOD00-83), at most 5 a type. The
// term is 2 to 100 characters (GAP-MOD00-82); a type the admin may not read never shows. The
// field is a combobox: arrows move, Enter opens, Esc closes.

/** How long typing must pause before the term is sent. */
const SETTLE_MS = 250;

export const GlobalSearch = forwardRef<HTMLInputElement>(function GlobalSearch(_, ref) {
  const [raw, setRaw] = useState('');
  const [settled, setSettled] = useState('');
  const [open, setOpen] = useState(false);
  const [chosen, setActive] = useState(0);
  const listId = useId();
  const root = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();

  useEffect(() => {
    const timer = setTimeout(() => setSettled(raw), SETTLE_MS);
    return () => clearTimeout(timer);
  }, [raw]);

  const term = searchTerm(settled);
  const results = useQuery({
    ...searchQuery(term.state === 'ready' ? term.q : ''),
    enabled: open && term.state === 'ready',
  });
  // A server refusal of the term's length shows as the box's own short or long state (P-1027).
  const state = searchStateAfter(term, results.error);
  const groups = useMemo(() => results.data?.groups ?? [], [results.data]);
  const options = useMemo(() => groups.flatMap((group) => group.items), [groups]);

  // The first option is active until the arrows move; a new term starts again at the first.
  const active = options.length > 0 ? Math.min(chosen, options.length - 1) : -1;
  /** Where each group's options start in the flat list the arrows move through. */
  const starts = useMemo(
    () =>
      groups.reduce<number[]>(
        (at, group, n) => [...at, n === 0 ? 0 : at[n - 1]! + groups[n - 1]!.items.length],
        [],
      ),
    [groups],
  );

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onPointer);
    return () => document.removeEventListener('pointerdown', onPointer);
  }, [open]);

  const go = (item: AdminSearchItem) => {
    setOpen(false);
    setRaw('');
    const link = internalLink(item.link);
    if (link) void navigate({ to: link as never });
  };

  const optionId = (index: number) => `${listId}-${index}`;
  const shown = open && raw.trim().length > 0;

  return (
    <div ref={root} className="relative min-w-0 flex-1 max-md:hidden">
      <label
        className={cn(
          'flex h-10 w-full max-w-120 items-center gap-2 rounded-sm border border-border-strong px-3 text-body-sm text-fg-2',
          shown && 'outline-2 outline-offset-2 outline-fg',
        )}
      >
        <Search aria-hidden focusable={false} className="size-4 shrink-0" />
        <input
          ref={ref}
          role="combobox"
          aria-label={t('admin.search.label')}
          aria-expanded={shown}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={shown && active >= 0 ? optionId(active) : undefined}
          data-testid="shell.search"
          placeholder={t('admin.search.placeholder')}
          value={raw}
          onChange={(event) => {
            setRaw(event.target.value);
            setActive(0);
            setOpen(true);
          }}
          onFocus={() => setOpen(true)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
              event.preventDefault();
              setOpen(true);
              setActive(
                Math.max(0, moveActive(active, options.length, event.key === 'ArrowDown' ? 1 : -1)),
              );
            } else if (event.key === 'Enter' && shown && options[active]) {
              event.preventDefault();
              go(options[active]);
            } else if (event.key === 'Escape') {
              event.stopPropagation();
              if (shown) setOpen(false);
              else event.currentTarget.blur();
            }
          }}
          className="min-w-0 flex-1 bg-transparent text-fg placeholder:text-fg-2"
        />
        <kbd aria-hidden className="font-code text-caption">
          /
        </kbd>
      </label>
      {shown ? (
        <div
          className="absolute top-full left-0 z-20 mt-1 w-150 max-w-[calc(100vw-2rem)] rounded-sm border border-border-strong bg-card pt-1.5 pb-2 shadow-menu"
          data-testid="shell.search.results"
        >
          <div id={listId} role="listbox" aria-label={t('admin.search.results')}>
            {groups.map((group, n) => (
              <div key={group.type} role="group" aria-label={searchTypeLabel(group.type)}>
                <div
                  aria-hidden
                  className="px-3.5 pt-3 pb-1 text-caption font-extrabold text-fg-2 uppercase"
                >
                  {searchTypeLabel(group.type)}
                </div>
                {group.items.map((item, k) => {
                  const at = starts[n]! + k;
                  return (
                    <div
                      key={`${group.type}:${item.id}`}
                      id={optionId(at)}
                      role="option"
                      aria-selected={at === active}
                      data-testid="shell.search.option"
                      onPointerDown={(event) => event.preventDefault()}
                      onClick={() => go(item)}
                      onPointerMove={() => setActive(at)}
                      className={cn(
                        'flex cursor-pointer items-center gap-3 px-3.5 py-2',
                        // P-1080 (TRX-856): an inset ring in the focus-ring colour, not only
                        // the faint fill, marks the option Enter opens.
                        at === active && 'bg-sunken inset-ring-2 inset-ring-fg',
                      )}
                    >
                      <span className="min-w-0 flex-1">
                        <b className="block text-body-sm">{item.title}</b>
                        {item.subtitle ? (
                          <span className="block text-body-sm text-fg-2">{item.subtitle}</span>
                        ) : null}
                      </span>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
          {term.state === 'ready' && looksLikeIdentifier(term.q) ? (
            <p className="px-3.5 py-2 text-body-sm text-fg-2" data-testid="shell.search.identifier">
              {t('admin.search.identifier_hint')}{' '}
              <Link to="/members" className="underline" onClick={() => setOpen(false)}>
                {t('admin.search.identifier_link')}
              </Link>
            </p>
          ) : null}
          <SearchState
            state={state}
            pending={term.state === 'ready' && (results.isPending || settled !== raw)}
            failed={results.isError && state === 'ready' ? searchFailure(results.error) : undefined}
            empty={term.state === 'ready' && results.isSuccess && options.length === 0}
            query={term.state === 'ready' ? term.q : ''}
          />
          {options.length > 0 ? (
            <p className="mt-1.5 border-t px-3.5 pt-2 text-caption text-fg-2">
              <kbd className="font-code">↑</kbd> <kbd className="font-code">↓</kbd>{' '}
              {t('admin.search.keys_move')} · <kbd className="font-code">Enter</kbd>{' '}
              {t('admin.search.keys_open')}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});

/**
 * Why the search failed. P-1021 (C7): too many searches (429) says how long to wait, as the API
 * gives it, rather than that search is unavailable.
 */
const searchFailure = (error: unknown) => {
  const problem = problemOf(error);
  return problem.status === 429
    ? t('admin.search.limited', { seconds: problem.retryAfterSeconds ?? 1 })
    : t('admin.search.error');
};

const SearchState = ({
  state,
  pending,
  failed,
  empty,
  query,
}: {
  state: SearchState;
  pending: boolean;
  /** The sentence for a failed search; none while it has not failed. */
  failed: string | undefined;
  empty: boolean;
  query: string;
}) => {
  const line = 'px-3.5 py-2 text-body-sm';
  if (state === 'short')
    return <p className={cn(line, 'text-fg-2')}>{t('admin.search.too_short')}</p>;
  if (state === 'long')
    return <p className={cn(line, 'text-fg-2')}>{t('admin.search.too_long')}</p>;
  // The server's own bounds (P-1027): no number, as the key's value is not known here.
  if (state === 'refused_short')
    return <p className={cn(line, 'text-fg-2')}>{t('admin.search.refused_short')}</p>;
  if (state === 'refused_long')
    return <p className={cn(line, 'text-fg-2')}>{t('admin.search.refused_long')}</p>;
  if (pending)
    return (
      <p className={cn(line, 'flex items-center gap-2 text-fg-2')} role="status">
        <Spinner />
        {t('admin.search.searching')}
      </p>
    );
  if (failed)
    return (
      <p className={line} role="alert">
        {failed}
      </p>
    );
  if (empty)
    return (
      <div className={line} role="status" data-testid="shell.search.empty">
        <b>{t('admin.search.no_matches', { query })}</b>
        <p className="text-fg-2">{t('admin.search.no_matches_help')}</p>
      </div>
    );
  return null;
};
