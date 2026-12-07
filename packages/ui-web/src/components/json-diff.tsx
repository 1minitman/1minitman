import type { ReactNode } from 'react';
import { cn } from '../lib/cn';

export type JsonDiffChange = 'added' | 'removed' | 'changed' | 'unchanged';

export interface JsonDiffRow {
  /** The field: a readable name, a dotted path, or both. */
  field: ReactNode;
  /** Stable key (the dotted path). */
  path: string;
  /** Value before, already rendered as text. `undefined` when the field did not exist. */
  before?: string;
  /** Value after. `undefined` when the field is removed. */
  after?: string;
}

export interface JsonDiffProps {
  rows: JsonDiffRow[];
  /** Names the diff ("What changes if this request is approved"). */
  caption: string;
  labels: {
    field: string;
    before: string;
    after: string;
    /** Words for each kind of change, read out and shown: never a symbol alone. */
    added: string;
    removed: string;
    changed: string;
    unchanged: string;
    /** Shown where a field has no value on that side ("Not set"). */
    empty: string;
  };
  className?: string;
}

/** Pure: how one row changed. */
export const diffChange = (row: Pick<JsonDiffRow, 'before' | 'after'>): JsonDiffChange => {
  if (row.before === undefined) return row.after === undefined ? 'unchanged' : 'added';
  if (row.after === undefined) return 'removed';
  return row.before === row.after ? 'unchanged' : 'changed';
};

/** Compares two flat records field by field, in the order the fields first appear. */
export const diffRecords = (
  before: Record<string, unknown>,
  after: Record<string, unknown>,
): JsonDiffRow[] => {
  const text = (value: unknown) =>
    value === undefined ? undefined : typeof value === 'string' ? value : JSON.stringify(value);
  const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])];
  return paths.map((path) => ({
    path,
    field: path,
    before: text(before[path]),
    after: text(after[path]),
  }));
};

/**
 * Field-level before and after, used by approvals, audit and config. Added and removed
 * values carry "+" and "−" and the change in words, so the diff reads without colour.
 */
export const JsonDiff = ({ rows, caption, labels, className }: JsonDiffProps) => (
  <table className={cn('w-full border-collapse text-left text-body-sm', className)}>
    <caption className="pb-2 text-left text-fg-2">{caption}</caption>
    <thead>
      <tr className="border-b border-border-strong">
        {[labels.field, labels.before, labels.after].map((heading) => (
          <th key={heading} scope="col" className="px-3 py-2 text-label text-fg-2 uppercase">
            {heading}
          </th>
        ))}
      </tr>
    </thead>
    <tbody>
      {rows.map((row) => {
        const change = diffChange(row);
        const beforeGone = change === 'changed' || change === 'removed';
        const afterNew = change === 'changed' || change === 'added';
        return (
          <tr key={row.path} data-change={change} className="border-b align-top">
            <th scope="row" className="px-3 py-2 font-semibold">
              {row.field}
            </th>
            <td className="px-3 py-2 font-code text-caption font-medium break-all">
              {row.before === undefined ? (
                <span className="font-sans text-fg-2">{labels.empty}</span>
              ) : (
                <>
                  {beforeGone ? <span aria-hidden>− </span> : null}
                  <span className={beforeGone ? 'line-through' : undefined}>{row.before}</span>
                  {beforeGone ? (
                    <>
                      {' '}
                      <span className="sr-only">{labels.removed}</span>
                    </>
                  ) : null}
                </>
              )}
            </td>
            <td className="px-3 py-2 font-code text-caption font-medium break-all">
              {row.after === undefined ? (
                <span className="font-sans text-fg-2">{labels.empty}</span>
              ) : (
                <>
                  {afterNew ? <span aria-hidden>+ </span> : null}
                  <span className={afterNew ? 'font-bold' : undefined}>{row.after}</span>
                </>
              )}{' '}
              <span className="font-sans text-fg-2">{labels[change]}</span>
            </td>
          </tr>
        );
      })}
    </tbody>
  </table>
);
