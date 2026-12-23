import { t, type MessageKey } from '../lib/i18n';

// Priority and severity 1–5 (MOD-09 plan rule 13, GAP-MOD09-08; P-0791): the number and its
// word, never colour alone. The words are console copy (coordinator, 21 Dec 2026): 1 Lowest,
// 2 Low, 3 Normal, 4 High, 5 Urgent; the T&S lead may rename them in the English catalogue (`locales/en/admin/`, P-0918).

export const priorityWord = (value: number): string =>
  value >= 1 && value <= 5 ? t(`admin.priority.${value}` as MessageKey) : String(value);

/** "5 · Urgent", for a select's option. */
export const priorityOption = (value: number): string => `${value} · ${priorityWord(value)}`;

export function PriorityValue({ value, testId }: { value: number; testId: string }) {
  return (
    <span className="inline-flex items-baseline gap-1">
      <span className="font-mono font-bold" data-testid={testId}>
        {value}
      </span>
      <span className="text-body-sm" data-testid={`${testId}_word`}>
        {priorityWord(value)}
      </span>
    </span>
  );
}
