import { Button, Notice } from '@1minitman/ui-web';
import { useQueryClient } from '@tanstack/react-query';
import { t } from '../lib/i18n';
import { needsStepUp, useStepUpConfirm } from './step-up';

// P-1015 (TRX-791): a read behind a `requires_reauth` permission is refused once the session's
// fresh check is older than `admin.reauth_window_minutes` (the API checks reads too, admin spec
// A03 rule 6). The page offers "Confirm it's you" and reads again once confirmed; it never opens
// the dialog by itself, and a background read never asks.

export function StepUpGate({
  action,
  onConfirmed,
}: {
  /** Finishes "Needed to …". */
  action: string;
  /** Reads again once the session is fresh. */
  onConfirmed: () => void;
}) {
  const confirm = useStepUpConfirm();
  const queryClient = useQueryClient();
  // Once fresh, every read refused for the same reason is read again too, not only this one.
  const confirmed = () => {
    void queryClient.invalidateQueries({ predicate: (query) => needsStepUp(query.state.error) });
    onConfirmed();
  };
  return (
    <div data-testid="step_up.gate">
      <Notice
        tone="warning"
        title={t('admin.step_up.gate_title')}
        action={
          confirm ? (
            <Button
              data-testid="step_up.gate_confirm"
              onClick={() =>
                void confirm(action)
                  .then(confirmed)
                  .catch(() => undefined)
              }
            >
              {t('admin.step_up.title')}
            </Button>
          ) : undefined
        }
      >
        {t('admin.step_up.gate_body')}
      </Notice>
    </div>
  );
}
