import { cn } from '@1minitman/ui-web';
import { Check } from 'lucide-react';
import { t, type MessageKey } from '../lib/i18n';

export const SETUP_STEPS = ['password', 'factor', 'codes', 'done'] as const;
export type SetupStep = (typeof SETUP_STEPS)[number];

const LABEL: Record<SetupStep, MessageKey> = {
  password: 'admin.enrol.step_password',
  factor: 'admin.enrol.step_factor',
  codes: 'admin.enrol.step_codes',
  done: 'admin.enrol.step_done',
};

/** Where the admin is in account setup (admin spec A02): done, current and to-do steps, in words too. */
export const Stepper = ({ current }: { current: SetupStep }) => {
  const at = SETUP_STEPS.indexOf(current);
  return (
    <ol aria-label={t('admin.enrol.progress')} className="flex flex-wrap gap-x-3 gap-y-1">
      {SETUP_STEPS.map((step, index) => {
        const state = index < at ? 'done' : index === at ? 'current' : 'todo';
        return (
          <li
            key={step}
            aria-current={state === 'current' ? 'step' : undefined}
            className={cn(
              'flex items-center gap-1 text-caption',
              state === 'current' ? 'font-bold text-fg underline underline-offset-4' : 'text-fg-2',
            )}
          >
            {state === 'done' ? (
              <Check aria-hidden focusable={false} className="size-3.5" />
            ) : (
              <span aria-hidden>{index + 1}.</span>
            )}
            {t(LABEL[step])}
            <span className="sr-only">
              {t(
                state === 'done'
                  ? 'admin.enrol.state_done'
                  : state === 'current'
                    ? 'admin.enrol.state_current'
                    : 'admin.enrol.state_todo',
              )}
            </span>
          </li>
        );
      })}
    </ol>
  );
};
