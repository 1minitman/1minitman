import { cn } from '@1minitman/ui-web';

// The review queues' tabs (P-0788; shared by A14 and, later, A13 and A12): one per kind, plus
// "All". Each is a button with `aria-pressed`, so a screen reader hears which queue is open, and
// the choice lives in the page's URL (the caller's `onChange`).

export interface QueueTab<V extends string> {
  value: V | undefined;
  label: string;
}

export function QueueTabs<V extends string>({
  tabs,
  value,
  onChange,
  label,
  testId = 'queue.tabs',
}: {
  tabs: readonly QueueTab<V>[];
  value: V | undefined;
  onChange: (value: V | undefined) => void;
  /** The group's accessible name ("Case kinds"). */
  label: string;
  testId?: string;
}) {
  return (
    <div role="group" aria-label={label} className="mb-4 flex flex-wrap gap-1" data-testid={testId}>
      {tabs.map((tab) => {
        const active = tab.value === value;
        return (
          <button
            key={tab.value ?? 'all'}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(tab.value)}
            className={cn(
              'min-h-9 rounded-full border px-3 text-body-sm',
              active
                ? 'border-fg bg-fg font-bold text-bg'
                : // P-1080 (TRX-856): a control's outline uses the 3:1 control border.
                  'border-border-strong text-fg hover:bg-surface',
            )}
            data-testid={`${testId}.${tab.value ?? 'all'}`}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );
}
