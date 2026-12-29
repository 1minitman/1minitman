import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import {
  DataTable,
  type DataTableColumn,
  type DataTableProps,
  type DataTableSort,
} from './data-table';

interface Member {
  id: string;
  name: string;
  city: string;
  reports: number;
}
const members: Member[] = [
  { id: '3f2a', name: 'Adaeze', city: 'Lagos', reports: 0 },
  { id: '91c4', name: 'Tobi', city: 'Lagos', reports: 1 },
  { id: '7d10', name: 'Zara', city: 'Abuja', reports: 0 },
];
const columns: DataTableColumn<Member>[] = [
  {
    id: 'name',
    header: 'Member',
    cell: (row) => <a href={`/members/${row.id}`}>{row.name}</a>,
    hideable: false,
    priority: true,
  },
  { id: 'city', header: 'City', cell: (row) => row.city },
  { id: 'reports', header: 'Reports', cell: (row) => row.reports, sortable: true, numeric: true },
];
const labels: DataTableProps<Member>['labels'] = {
  selectAllOnPage: 'Select all 3 on this page',
  selectRow: (row) => `Select ${row}`,
  columns: 'Columns',
  sortBy: (header) => `Sort by ${header}`,
  actions: 'Actions',
  previous: 'Previous',
  next: 'Next',
  pager: 'Pages',
};

const Table = (props: Partial<DataTableProps<Member>>) => {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<DataTableSort>({ columnId: 'reports', direction: 'desc' });
  return (
    <DataTable
      caption="Members in Nigeria who joined since 1 Aug"
      columns={columns}
      rows={members}
      getRowId={(row) => row.id}
      getRowLabel={(row) => `${row.name} (…${row.id})`}
      sort={sort}
      onSortChange={setSort}
      selectedIds={selected}
      onSelectedIdsChange={setSelected}
      hiddenColumnIds={hidden}
      onHiddenColumnIdsChange={setHidden}
      labels={labels}
      {...props}
    />
  );
};
const dataRows = () => screen.getAllByRole('row').slice(1);

describe('DataTable', () => {
  it('is a real table with a caption, column headers and aria-sort only on sortable columns', () => {
    render(<Table />);
    expect(
      screen.getByRole('table', { name: 'Members in Nigeria who joined since 1 Aug' }),
    ).toBeVisible();
    expect(screen.getByRole('columnheader', { name: /Reports/ })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
    expect(screen.getByRole('columnheader', { name: 'City' })).not.toHaveAttribute('aria-sort');
    expect(screen.queryByRole('button', { name: 'Sort by City' })).toBeNull();
  });

  it('asks the caller for the other direction when a sorted header is pressed', async () => {
    const onSortChange = vi.fn();
    render(<Table onSortChange={onSortChange} />);
    await userEvent.click(screen.getByRole('button', { name: 'Sort by Reports' }));
    expect(onSortChange).toHaveBeenCalledExactlyOnceWith({ columnId: 'reports', direction: 'asc' });
  });

  it('asks for a column’s first direction when an unsorted header is pressed', async () => {
    const onSortChange = vi.fn();
    const dated = [
      ...columns,
      {
        id: 'joined',
        header: 'Joined',
        cell: (row: Member) => row.city,
        sortable: true,
        firstDirection: 'asc' as const,
      },
    ];
    render(<Table columns={dated} onSortChange={onSortChange} />);
    await userEvent.click(screen.getByRole('button', { name: 'Sort by Joined' }));
    expect(onSortChange).toHaveBeenCalledExactlyOnceWith({ columnId: 'joined', direction: 'asc' });
  });

  it('P-1181: the selection column header keeps its name in text for phones, where the box hides', () => {
    render(<Table />);
    const header = screen.getAllByRole('columnheader')[0]!;
    // Below `sm` the box is hidden (`max-sm:hidden`) and the text shows to screen readers only
    // (the header row is `sr-only` there); from `sm` up the box carries the name.
    const text = within(header).getByText('Select all 3 on this page');
    expect(text).toHaveClass('sm:hidden');
    expect(within(header).getByRole('checkbox').closest('.max-sm\\:hidden')).not.toBeNull();
  });

  it('selects the page from the header box, named for the page and never for all results', async () => {
    const user = userEvent.setup();
    render(<Table />);
    const all = screen.getByRole('checkbox', { name: 'Select all 3 on this page' });
    await user.click(screen.getByRole('checkbox', { name: 'Select Tobi (…91c4)' }));
    expect(all).toBePartiallyChecked();
    await user.click(all);
    expect(dataRows().every((row) => row.getAttribute('aria-selected') === 'true')).toBe(true);
    await user.click(all);
    expect(dataRows().every((row) => row.getAttribute('aria-selected') === 'false')).toBe(true);
  });

  it('works from the keyboard alone: arrows move, Space selects, Enter opens', async () => {
    const user = userEvent.setup();
    const onOpenRow = vi.fn();
    render(<Table onOpenRow={onOpenRow} />);
    const [first, second, third] = dataRows();

    first!.focus();
    await user.keyboard('{ArrowDown}');
    expect(second).toHaveFocus();
    await user.keyboard(' ');
    expect(second).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{End}');
    expect(third).toHaveFocus();
    await user.keyboard('{ArrowDown}');
    expect(third).toHaveFocus();
    await user.keyboard('{Home}{ArrowUp}');
    expect(first).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(onOpenRow).toHaveBeenCalledExactlyOnceWith(members[0], { newTab: false });
  });

  it('keeps one row in the tab order, the one last focused', async () => {
    const user = userEvent.setup();
    render(<Table />);
    const [first, second] = dataRows();
    expect(first).toHaveAttribute('tabindex', '0');
    first!.focus();
    await user.keyboard('{ArrowDown}');
    expect(first).toHaveAttribute('tabindex', '-1');
    expect(second).toHaveAttribute('tabindex', '0');
  });

  it('keeps a row in the tab order when the focused row leaves the page', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Table />);
    dataRows()[0]!.focus();
    await user.keyboard('{ArrowDown}');
    expect(dataRows()[1]).toHaveAttribute('tabindex', '0');

    // The record under focus is removed (an action, a filter, the next page).
    rerender(<Table rows={[members[0]!, members[2]!]} />);
    expect(dataRows().map((row) => row.getAttribute('tabindex'))).toEqual(['0', '-1']);

    rerender(<Table rows={[]} />);
    rerender(<Table rows={members} />);
    expect(dataRows().filter((row) => row.getAttribute('tabindex') === '0')).toHaveLength(1);
  });

  it('a text selection elsewhere on the page does not block a row click; one in the row does', async () => {
    const user = userEvent.setup();
    const onOpenRow = vi.fn();
    render(
      <>
        <p>Text outside the table</p>
        <Table onOpenRow={onOpenRow} />
      </>,
    );
    const select = (node: Node) => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
    };

    select(screen.getByText('Text outside the table'));
    await user.pointer({ keys: '[MouseLeft]', target: screen.getByText('Abuja') });
    select(screen.getByText('Text outside the table'));
    screen.getByText('Abuja').click();
    expect(onOpenRow).toHaveBeenCalled();

    onOpenRow.mockClear();
    select(screen.getByText('Abuja'));
    screen.getByText('Abuja').click();
    expect(onOpenRow).not.toHaveBeenCalled();
  });

  it('keeps table roles on every part, so the card layout does not lose them', () => {
    render(<Table />);
    const table = screen.getByRole('table');
    expect(table.querySelectorAll('[role="row"]')).toHaveLength(members.length + 1);
    expect(
      table.querySelectorAll('td:not([role="cell"]), th:not([role="columnheader"])'),
    ).toHaveLength(0);
    expect(
      table.querySelectorAll('thead:not([role="rowgroup"]), tbody:not([role="rowgroup"])'),
    ).toHaveLength(0);
  });

  it('opens the drawer on a row click, the full page on Ctrl or Cmd click, and nothing on a control inside the row', async () => {
    const user = userEvent.setup();
    const onOpenRow = vi.fn();
    render(<Table onOpenRow={onOpenRow} />);
    await user.click(screen.getByText('Abuja'));
    expect(onOpenRow).toHaveBeenLastCalledWith(members[2], { newTab: false });

    await user.keyboard('{Control>}');
    await user.click(screen.getByText('Abuja'));
    await user.keyboard('{/Control}');
    expect(onOpenRow).toHaveBeenLastCalledWith(members[2], { newTab: true });

    await user.click(screen.getByRole('checkbox', { name: 'Select Zara (…7d10)' }));
    expect(onOpenRow).toHaveBeenCalledTimes(2);
  });

  it('hides a column from the chooser, and never lets a fixed column be hidden', async () => {
    const user = userEvent.setup();
    render(<Table />);
    await user.click(screen.getByRole('button', { name: 'Columns' }));
    expect(screen.getByRole('menuitemcheckbox', { name: 'Member' })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    await user.click(screen.getByRole('menuitemcheckbox', { name: 'City' }));
    expect(screen.queryByRole('columnheader', { name: 'City' })).toBeNull();
    expect(screen.queryByText('Abuja')).toBeNull();
  });

  it('gives a keyboard-focused column in the chooser the focus ring (P-1080 (TRX-856))', async () => {
    const user = userEvent.setup();
    render(<Table />);
    screen.getByRole('button', { name: 'Columns' }).focus();
    await user.keyboard('{Enter}');
    const items = screen.getAllByRole('menuitemcheckbox');
    for (const item of items) {
      // The highlight fill alone is under 3:1; the 2 px ring in the focus colour is drawn
      // inside the item on keyboard focus.
      expect(item).toHaveClass('focus-visible:inset-ring-2', 'focus-visible:inset-ring-fg');
    }
    expect(screen.getByRole('menu')).toHaveClass('border-border-strong');
    await user.keyboard('{ArrowDown}');
    expect(items).toContain(document.activeElement);
  });

  it('names the table by its caption without a redundant caption role (P-1080 (TRX-856))', () => {
    render(<Table />);
    const caption = screen.getByText('Members in Nigeria who joined since 1 Aug');
    expect(caption.tagName).toBe('CAPTION');
    expect(caption).not.toHaveAttribute('role');
  });

  it('pages by cursor with Previous and Next, off at either end', async () => {
    const user = userEvent.setup();
    const onNext = vi.fn();
    render(
      <Table
        pager={{
          summary: 'Showing 1–3 of about 1,200',
          hasPrevious: false,
          hasNext: true,
          onPrevious: vi.fn(),
          onNext,
        }}
      />,
    );
    const pager = screen.getByRole('navigation', { name: 'Pages' });
    expect(within(pager).getByText('Showing 1–3 of about 1,200')).toBeVisible();
    expect(within(pager).getByRole('button', { name: 'Previous' })).toBeDisabled();
    await user.click(within(pager).getByRole('button', { name: 'Next' }));
    expect(onNext).toHaveBeenCalledOnce();
  });

  it('renders row actions under a named column, and no selection column when not selectable', () => {
    render(
      <Table
        selectedIds={undefined}
        onSelectedIdsChange={undefined}
        rowActions={(row) => <button type="button">Claim {row.name}</button>}
      />,
    );
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByRole('columnheader', { name: 'Actions' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Claim Zara' })).toBeVisible();
  });

  it('shows an empty page as a table with no rows', () => {
    render(<Table rows={[]} />);
    expect(dataRows()).toHaveLength(0);
    expect(screen.getByRole('checkbox', { name: 'Select all 3 on this page' })).not.toBeChecked();
  });
});
