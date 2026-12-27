import { Dialog, cn } from '@1minitman/ui-web';
import { useNavigate } from '@tanstack/react-router';
import { Search } from 'lucide-react';
import { useId, useMemo, useState } from 'react';
import { t } from '../lib/i18n';
import { fuzzyFilter } from './fuzzy';
import type { NavGroup } from './navigation';
import { GO_TO } from './shortcut-list';

/** Something the palette runs that is not a page: a preference, the shortcut list, sign-out. */
export interface PaletteAction {
  id: string;
  title: string;
  run: () => void;
}

interface Target {
  key: string;
  title: string;
  /** A page to open, or an action to run. */
  to?: string;
  run?: () => void;
  /** The "g m" shortcut for this page, when it has one. */
  hint?: string;
}

const pageTargets = (groups: readonly NavGroup[]): Target[] =>
  groups.flatMap((group) =>
    group.items.map((item) => {
      const groupName = t(group.label);
      const itemName = t(item.label);
      return {
        key: item.to,
        to: item.to,
        title: groupName === itemName ? itemName : `${groupName} · ${itemName}`,
        hint: GO_TO.find((entry) => entry.to === item.to)?.keys,
      };
    }),
  );

export interface CommandPaletteProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The pages it offers: those this admin may open. */
  groups: readonly NavGroup[];
  /** Actions after the pages (stage B); none on a page with no session. */
  actions?: readonly PaletteAction[];
}

/**
 * The command palette (admin spec A04): the pages this admin may open, then actions that need
 * no form (theme, density, the shortcut list, sign-out). It never runs a write on a record.
 * Fuzzy match on titles; up and down arrows move, Enter opens or runs, Esc closes.
 */
export const CommandPalette = ({
  open,
  onOpenChange,
  groups,
  actions = [],
}: CommandPaletteProps) => {
  const navigate = useNavigate();
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const listId = useId();
  const all = useMemo<Target[]>(
    () => [
      ...pageTargets(groups),
      ...actions.map((action) => ({
        key: `action:${action.id}`,
        title: action.title,
        run: action.run,
      })),
    ],
    [groups, actions],
  );
  const results = useMemo(() => fuzzyFilter(query, all, (target) => target.title), [all, query]);
  const current = Math.min(active, Math.max(0, results.length - 1));

  // Each opening starts with an empty query.
  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setQuery('');
      setActive(0);
    }
  }

  const go = (target: Target | undefined) => {
    if (!target) return;
    onOpenChange(false);
    if (target.run) target.run();
    else if (target.to) void navigate({ to: target.to });
  };

  const optionId = (index: number) => `${listId}-${index}`;

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('admin.palette.title')}
      hideTitle
      data-testid="shell.palette"
      className="top-16 max-h-[calc(100dvh-5rem)] max-w-2xl translate-y-0 gap-0 overflow-hidden p-0"
    >
      {/* P-1080 (TRX-856): the input draws no outline of its own, so its row shows the focus
          ring (the console's 2 px `fg` ring, drawn inside so the dialog does not clip it). */}
      <div className="flex h-14 shrink-0 items-center gap-3 border-b px-4 focus-within:inset-ring-2 focus-within:inset-ring-fg">
        <Search aria-hidden focusable={false} className="size-4.5 shrink-0 text-fg-2" />
        <input
          type="text"
          role="combobox"
          aria-label={t('admin.palette.input_label')}
          aria-expanded
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={results.length > 0 ? optionId(current) : undefined}
          placeholder={t('admin.palette.placeholder')}
          autoComplete="off"
          spellCheck={false}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setActive(Math.min(results.length - 1, current + 1));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setActive(Math.max(0, current - 1));
            } else if (event.key === 'Home') {
              event.preventDefault();
              setActive(0);
            } else if (event.key === 'End') {
              event.preventDefault();
              setActive(results.length - 1);
            } else if (event.key === 'Enter') {
              event.preventDefault();
              go(results[current]);
            }
          }}
          className="h-full min-w-0 flex-1 bg-transparent text-body outline-none placeholder:text-fg-2"
        />
        <kbd className="rounded-sm border px-1.5 font-code text-caption text-fg-2">Esc</kbd>
      </div>
      <ul
        id={listId}
        role="listbox"
        aria-label={t('admin.palette.results')}
        className="min-h-0 flex-1 overflow-y-auto p-1.5"
      >
        {results.map((target, index) => (
          <li
            key={target.key}
            id={optionId(index)}
            role="option"
            aria-selected={index === current}
            ref={
              index === current
                ? (element) => element?.scrollIntoView({ block: 'nearest' })
                : undefined
            }
            onMouseMove={() => setActive(index)}
            onClick={() => go(target)}
            className={cn(
              'flex min-h-10 cursor-pointer items-center gap-3 rounded-sm px-3.5 text-body-sm font-semibold',
              // P-1080 (TRX-856): the fill alone is too faint (under 3:1), so the active
              // option also gets the focus-ring colour as an inset ring.
              index === current && 'bg-sunken inset-ring-2 inset-ring-fg',
            )}
          >
            <span className="min-w-0 flex-1 truncate">{target.title}</span>
            {target.hint ? (
              <kbd className="font-code text-caption text-fg-2">{target.hint}</kbd>
            ) : null}
          </li>
        ))}
      </ul>
      {/* Always mounted, so a change of text is announced: the count, or that nothing matches. */}
      <p
        role="status"
        data-testid="shell.palette.status"
        className={results.length === 0 ? 'px-5 pb-5 text-body-sm text-fg-2' : 'sr-only'}
      >
        {results.length === 0
          ? t('admin.palette.empty', { query: query.trim() })
          : t('admin.palette.count', { count: results.length })}
      </p>
      <p className="shrink-0 border-t px-4 py-2.5 text-caption text-fg-2">
        {t('admin.palette.hint')}
      </p>
    </Dialog>
  );
};
