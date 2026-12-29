import * as Menu from '@radix-ui/react-dropdown-menu';
import {
  columnVisibilityFeature,
  rowSelectionFeature,
  rowSortingFeature,
  tableFeatures,
  useTable,
  type ColumnDef,
  type RowSelectionState,
  type SortingState,
  type Updater,
  type ColumnVisibilityState,
  type RowData,
} from '@tanstack/react-table';
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsUpDown,
  Columns3,
} from 'lucide-react';
import {
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from 'react';
import { cn } from '../lib/cn';
import { Button } from './button';
import { Checkbox } from './input';

// Sorting is manual: the API sorts (keyset pagination), the table only shows and requests it.
const features = tableFeatures({ columnVisibilityFeature, rowSelectionFeature, rowSortingFeature });

export interface DataTableColumn<TRow extends RowData> {
  /** Stable id: the API's sort field for a sortable column, and the key in a saved view. */
  id: string;
  header: string;
  cell: (row: TRow) => ReactNode;
  /** Only for fields the endpoint lists as indexed and sortable. */
  sortable?: boolean;
  /** The direction a first press on this header asks for (a deadline: soonest first). */
  firstDirection?: 'asc' | 'desc';
  /** False for columns that must stay (the name). Default true. */
  hideable?: boolean;
  /** Right-aligned tabular figures. */
  numeric?: boolean;
  /** Kept between 600 and 1023 px; other columns are dropped there. Default false. */
  priority?: boolean;
}

export interface DataTableSort {
  columnId: string;
  direction: 'asc' | 'desc';
}

export interface DataTableProps<TRow extends RowData> {
  /** Names the list and its filters ("Members in Nigeria who joined since 1 Aug"). */
  caption: string;
  columns: DataTableColumn<TRow>[];
  /** One page of rows from the API. Keep the array reference stable between renders. */
  rows: TRow[];
  getRowId: (row: TRow) => string;
  /** The row in words for labels in context ("Adaeze (…3f2a)"). */
  getRowLabel: (row: TRow) => string;

  /** The current sort, from the URL. */
  sort?: DataTableSort;
  /** Changing the sort resets the cursor; the caller does both in one URL update. */
  onSortChange?: (sort: DataTableSort) => void;

  /** Selected row ids on this page. Leave out to make the table non-selectable. */
  selectedIds?: ReadonlySet<string>;
  onSelectedIdsChange?: (ids: Set<string>) => void;

  /** Hidden columns by id, persisted per view by the caller. */
  hiddenColumnIds?: ReadonlySet<string>;
  onHiddenColumnIdsChange?: (ids: Set<string>) => void;

  /**
   * Opens a row. A plain click or Enter opens the detail drawer; Ctrl or Cmd click asks for
   * the full page in a new tab.
   */
  onOpenRow?: (row: TRow, options: { newTab: boolean }) => void;
  /** Buttons at the end of each row, labelled in context ("Claim case R-20418"). */
  rowActions?: (row: TRow) => ReactNode;

  /** Cursor pager. `summary` is the "Showing 51–100 of about 1,200" line, built by the caller. */
  pager?: {
    summary: string;
    hasPrevious: boolean;
    hasNext: boolean;
    onPrevious: () => void;
    onNext: () => void;
  };

  labels: {
    /** "Select all 50 on this page": never "all results" without an export job. */
    selectAllOnPage: string;
    /** "Select Adaeze (…3f2a)" */
    selectRow: (rowLabel: string) => string;
    /** Column chooser button ("Columns"). */
    columns: string;
    /** Accessible name for the header button: "Sort by Joined". */
    sortBy: (header: string) => string;
    /** Header of the row actions column, for screen readers ("Actions"). */
    actions: string;
    previous: string;
    next: string;
    /** Accessible name of the pager ("Pages"). */
    pager: string;
  };
  className?: string;
  'data-testid'?: string;
}

const toSet = (state: Record<string, boolean>) =>
  new Set(Object.keys(state).filter((id) => state[id]));
const resolve = <T,>(updater: Updater<T>, previous: T): T =>
  typeof updater === 'function' ? (updater as (old: T) => T)(previous) : updater;

const INTERACTIVE =
  'a, button, input, select, textarea, label, [role="menuitem"], [role="checkbox"]';

/**
 * The console's list table (admin spec A01). Real `<table>` semantics with a caption,
 * `scope` headers and `aria-sort`; a sticky header; a column chooser; selection limited to
 * the page; cursor paging. Keyboard: up and down move between rows, Enter opens, Space
 * selects. Below 600 px each row is shown as a card.
 */
export const DataTable = <TRow extends RowData>({
  caption,
  columns,
  rows,
  getRowId,
  getRowLabel,
  sort,
  onSortChange,
  selectedIds,
  onSelectedIdsChange,
  hiddenColumnIds,
  onHiddenColumnIdsChange,
  onOpenRow,
  rowActions,
  pager,
  labels,
  className,
  ...rest
}: DataTableProps<TRow>) => {
  const selectable = selectedIds !== undefined && onSelectedIdsChange !== undefined;
  const body = useRef<HTMLTableSectionElement>(null);

  const columnDefs = useMemo<ColumnDef<typeof features, TRow>[]>(
    () =>
      columns.map((column) => ({
        id: column.id,
        header: column.header,
        // The library only lets a column sort when it can read a value. Sorting is done by
        // the API, so the value is never used: the accessor is there to pass that check.
        accessorFn: () => null,
        enableSorting: column.sortable === true,
        ...(column.firstDirection ? { sortDescFirst: column.firstDirection === 'desc' } : {}),
        enableHiding: column.hideable !== false,
      })),
    [columns],
  );
  const byId = useMemo(() => new Map(columns.map((column) => [column.id, column])), [columns]);

  const sorting = useMemo<SortingState>(
    () => (sort ? [{ id: sort.columnId, desc: sort.direction === 'desc' }] : []),
    [sort],
  );
  const rowSelection = useMemo<RowSelectionState>(
    () => Object.fromEntries([...(selectedIds ?? [])].map((id) => [id, true])),
    [selectedIds],
  );
  const columnVisibility = useMemo<ColumnVisibilityState>(
    () => Object.fromEntries([...(hiddenColumnIds ?? [])].map((id) => [id, false])),
    [hiddenColumnIds],
  );

  const table = useTable({
    features,
    columns: columnDefs,
    data: rows,
    getRowId,
    manualSorting: true,
    enableSortingRemoval: false,
    enableMultiSort: false,
    enableRowSelection: selectable,
    state: { sorting, rowSelection, columnVisibility },
    onSortingChange: (updater) => {
      const next = resolve(updater, sorting)[0];
      if (next) onSortChange?.({ columnId: next.id, direction: next.desc ? 'desc' : 'asc' });
    },
    onRowSelectionChange: (updater) => onSelectedIdsChange?.(toSet(resolve(updater, rowSelection))),
    onColumnVisibilityChange: (updater) => {
      const next = resolve(updater, columnVisibility);
      onHiddenColumnIdsChange?.(new Set(Object.keys(next).filter((id) => next[id] === false)));
    },
  });

  const visible = table.getVisibleLeafColumns();
  const tableRows = table.getRowModel().rows;
  const allSelected = selectable && tableRows.length > 0 && table.getIsAllPageRowsSelected();
  const someSelected = selectable && !allSelected && table.getIsSomePageRowsSelected();

  // Roving focus: one row is in the tab order. It is the row last focused, or the first row
  // when that row is no longer on the page (a new page, a filter, a removed record).
  const [activeRowId, setActiveRowId] = useState<string>();
  const tabStopId = tableRows.some((row) => row.id === activeRowId)
    ? activeRowId
    : tableRows[0]?.id;

  const focusRow = (index: number) =>
    body.current?.querySelectorAll<HTMLTableRowElement>('tr[data-row]')[index]?.focus();

  const onRowKeyDown = (
    event: KeyboardEvent<HTMLTableRowElement>,
    index: number,
    row: (typeof tableRows)[number],
  ) => {
    // Keys pressed inside a control in the row belong to that control.
    if (event.target !== event.currentTarget) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusRow(Math.min(tableRows.length - 1, index + 1));
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusRow(Math.max(0, index - 1));
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusRow(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusRow(tableRows.length - 1);
    } else if (event.key === 'Enter' && onOpenRow) {
      event.preventDefault();
      onOpenRow(row.original, { newTab: event.metaKey || event.ctrlKey });
    } else if (event.key === ' ' && selectable) {
      event.preventDefault();
      row.toggleSelected();
    }
  };

  const onRowClick = (event: MouseEvent<HTMLTableRowElement>, row: (typeof tableRows)[number]) => {
    if (!onOpenRow) return;
    if ((event.target as HTMLElement).closest(INTERACTIVE)) return;
    // A click that ends a text selection in this row is a copy, not an open. Text selected
    // elsewhere on the page does not count.
    const selection = window.getSelection();
    if (
      selection &&
      !selection.isCollapsed &&
      selection.toString() !== '' &&
      event.currentTarget.contains(selection.anchorNode)
    ) {
      return;
    }
    onOpenRow(row.original, { newTab: event.metaKey || event.ctrlKey });
  };

  const cellPad = 'px-4 compact:px-3';
  const hideOnTablet = (id: string) => (byId.get(id)?.priority ? '' : 'max-md:hidden max-sm:flex');

  return (
    <div className={cn('flex flex-col', className)} {...rest}>
      {onHiddenColumnIdsChange ? (
        <div className="flex justify-end p-2 max-sm:hidden">
          <Menu.Root>
            <Menu.Trigger asChild>
              <Button variant="secondary" size="compact">
                <Columns3 aria-hidden focusable={false} className="size-4" />
                {labels.columns}
              </Button>
            </Menu.Trigger>
            <Menu.Portal>
              <Menu.Content
                align="end"
                sideOffset={4}
                className="z-50 min-w-48 rounded-md border border-border-strong bg-raised p-1 text-body-sm shadow-menu"
              >
                {table.getAllLeafColumns().map((column) => (
                  <Menu.CheckboxItem
                    key={column.id}
                    checked={column.getIsVisible()}
                    disabled={!column.getCanHide()}
                    onCheckedChange={(checked) => column.toggleVisibility(checked)}
                    // Keep the menu open so several columns can be changed in one go.
                    onSelect={(event) => event.preventDefault()}
                    // P-1080 (TRX-856): the highlight fill is under 3:1 against the menu, so
                    // keyboard focus also draws the console's 2 px focus ring, inside the item.
                    className="flex min-h-9 cursor-pointer items-center gap-2 rounded-sm px-2 font-semibold outline-none focus-visible:inset-ring-2 focus-visible:inset-ring-fg data-disabled:cursor-not-allowed data-disabled:text-fg-2 data-highlighted:bg-surface"
                  >
                    <span className="flex size-4 items-center justify-center">
                      <Menu.ItemIndicator>
                        <Check aria-hidden focusable={false} className="size-4" />
                      </Menu.ItemIndicator>
                    </span>
                    {byId.get(column.id)?.header}
                  </Menu.CheckboxItem>
                ))}
              </Menu.Content>
            </Menu.Portal>
          </Menu.Root>
        </div>
      ) : null}

      <div className="overflow-x-auto">
        {/* The card layout below 600 px changes `display`, which makes some browsers drop the
            table semantics; the explicit roles keep them. */}
        <table
          role="table"
          className="w-full border-separate border-spacing-0 text-left text-body compact:text-body-sm max-sm:block"
        >
          <caption className={cn('py-2 text-left text-body-sm text-fg-2 max-sm:block', cellPad)}>
            {caption}
          </caption>
          <thead role="rowgroup" className="max-sm:sr-only">
            <tr role="row">
              {selectable ? (
                <th
                  role="columnheader"
                  scope="col"
                  className="sticky top-0 z-10 w-12 border-b border-border-strong bg-bg px-2"
                >
                  {/* Phones show rows as cards with no header: the hidden control takes no focus,
                      and the cell keeps its name for screen readers (P-1181, axe
                      `empty-table-header`), as the sortable headers do. */}
                  <span className="sm:hidden">{labels.selectAllOnPage}</span>
                  <span className="contents max-sm:hidden">
                    <Checkbox
                      aria-label={labels.selectAllOnPage}
                      checked={allSelected}
                      indeterminate={someSelected}
                      onChange={table.getToggleAllPageRowsSelectedHandler()}
                    />
                  </span>
                </th>
              ) : null}
              {visible.map((column) => {
                const definition = byId.get(column.id);
                const direction = column.getIsSorted();
                const SortIcon =
                  direction === 'asc' ? ArrowUp : direction === 'desc' ? ArrowDown : ChevronsUpDown;
                return (
                  <th
                    key={column.id}
                    role="columnheader"
                    scope="col"
                    aria-sort={
                      column.getCanSort()
                        ? direction === 'asc'
                          ? 'ascending'
                          : direction === 'desc'
                            ? 'descending'
                            : 'none'
                        : undefined
                    }
                    className={cn(
                      'sticky top-0 z-10 h-10 border-b border-border-strong bg-bg text-label whitespace-nowrap text-fg-2 uppercase',
                      cellPad,
                      definition?.numeric && 'text-right',
                      hideOnTablet(column.id),
                    )}
                  >
                    {column.getCanSort() ? (
                      <>
                        {/* Phones hide the header (cards): the name stays for screen readers, and
                          the sort button, which no one can see there, takes no focus. */}
                        <span className="sm:hidden">{definition?.header}</span>
                        <button
                          type="button"
                          aria-label={labels.sortBy(definition?.header ?? column.id)}
                          onClick={column.getToggleSortingHandler()}
                          className="inline-flex min-h-8 items-center gap-1 text-label uppercase max-sm:hidden"
                        >
                          {definition?.header}
                          <SortIcon
                            aria-hidden
                            focusable={false}
                            className={cn('size-4', direction ? 'text-fg' : 'text-fg-3')}
                          />
                        </button>
                      </>
                    ) : (
                      definition?.header
                    )}
                  </th>
                );
              })}
              {rowActions ? (
                <th
                  role="columnheader"
                  scope="col"
                  className="sticky top-0 z-10 border-b border-border-strong bg-bg"
                >
                  <span className="sr-only">{labels.actions}</span>
                </th>
              ) : null}
            </tr>
          </thead>
          <tbody ref={body} role="rowgroup" className="max-sm:flex max-sm:flex-col max-sm:gap-3">
            {tableRows.map((row, index) => {
              const selected = selectable && row.getIsSelected();
              const label = getRowLabel(row.original);
              return (
                <tr
                  role="row"
                  key={row.id}
                  data-row
                  data-selected={selected || undefined}
                  aria-selected={selectable ? selected : undefined}
                  tabIndex={row.id === tabStopId ? 0 : -1}
                  onFocus={(event) => {
                    if (event.target === event.currentTarget) setActiveRowId(row.id);
                  }}
                  onKeyDown={(event) => onRowKeyDown(event, index, row)}
                  onClick={(event) => onRowClick(event, row)}
                  className={cn(
                    'group -outline-offset-2 hover:bg-surface data-selected:bg-sunken max-sm:flex max-sm:flex-col max-sm:rounded-sm max-sm:border max-sm:p-3',
                    onOpenRow && 'cursor-pointer',
                  )}
                >
                  {selectable ? (
                    <td
                      role="cell"
                      className="h-12 border-b px-2 compact:h-9 max-sm:h-auto max-sm:border-0 max-sm:p-0"
                    >
                      <Checkbox
                        aria-label={labels.selectRow(label)}
                        checked={selected}
                        onChange={row.getToggleSelectedHandler()}
                      />
                    </td>
                  ) : null}
                  {visible.map((column) => {
                    const definition = byId.get(column.id);
                    return (
                      <td
                        role="cell"
                        key={column.id}
                        data-label={definition?.header}
                        className={cn(
                          'h-12 border-b compact:h-9',
                          cellPad,
                          definition?.numeric && 'text-right tabular-nums',
                          hideOnTablet(column.id),
                          // Card layout: the header becomes a label in front of the value.
                          'max-sm:flex max-sm:h-auto max-sm:items-center max-sm:justify-between max-sm:gap-3 max-sm:border-0 max-sm:px-0 max-sm:py-1 max-sm:text-left max-sm:before:text-body-sm max-sm:before:font-semibold max-sm:before:text-fg-2 max-sm:before:content-[attr(data-label)]',
                        )}
                      >
                        {definition?.cell(row.original)}
                      </td>
                    );
                  })}
                  {rowActions ? (
                    <td
                      role="cell"
                      className="h-12 border-b px-2 text-right compact:h-9 max-sm:h-auto max-sm:border-0 max-sm:p-0 max-sm:pt-2"
                    >
                      {rowActions(row.original)}
                    </td>
                  ) : null}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {pager ? (
        <nav
          aria-label={labels.pager}
          className={cn('flex flex-wrap items-center gap-3 py-3', cellPad)}
        >
          <p className="flex-1 text-body-sm text-fg-2 tabular-nums">{pager.summary}</p>
          <Button
            variant="secondary"
            size="compact"
            disabled={!pager.hasPrevious}
            onClick={pager.onPrevious}
          >
            <ChevronLeft aria-hidden focusable={false} className="size-4" />
            {labels.previous}
          </Button>
          <Button
            variant="secondary"
            size="compact"
            disabled={!pager.hasNext}
            onClick={pager.onNext}
          >
            {labels.next}
            <ChevronRight aria-hidden focusable={false} className="size-4" />
          </Button>
        </nav>
      ) : null}
    </div>
  );
};
