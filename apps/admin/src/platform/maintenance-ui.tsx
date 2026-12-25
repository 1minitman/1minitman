import { Button, ConfirmDialog, useToast } from '@1minitman/ui-web';
import { Link } from '@tanstack/react-router';
import { Construction } from 'lucide-react';
import { t } from '../lib/i18n';
import { bannerText, type MaintenanceWindow } from '../lib/maintenance';
import { problemMessage, problemOf } from '../lib/problem';
import { LIMITS } from '../lib/rbac';
import { isStepUpCancelled, useLiveMaintenance, useMaintenanceEnd } from './config-queries';

// The parts the A31e page and the console header share (MOD-02-ADM-01c).

/**
 * The header's "Maintenance live on … until …" while a window is live (GAP-MOD02-57): for an
 * admin who may read maintenance. "End now" opens the page's end dialog for that window.
 */
export const MaintenanceBanner = () => {
  const query = useLiveMaintenance();
  // Every window the read answers is in force; the newest start comes first.
  const live = query.data?.items[0];
  if (!live) return null;
  return (
    <div
      role="status"
      data-testid="shell.maintenance"
      className="flex shrink-0 flex-wrap items-center gap-3 border-b px-6 py-2.5 text-body-sm font-bold"
    >
      <Construction aria-hidden focusable={false} className="size-4.5 shrink-0 text-warning" />
      <span className="min-w-0 flex-1">{bannerText(live)}</span>
      <Button asChild variant="secondary" size="compact">
        <Link
          to="/platform/maintenance"
          search={{ end: live.id }}
          data-testid="shell.maintenance.end"
        >
          {t('admin.maintenance.end_now')}
        </Link>
      </Button>
    </div>
  );
};

/**
 * "End maintenance now?": the window ends at once, with a reason (no approval, TRX-028). The
 * text is the board's general sentence; a window carries no text of its own (GAP-MOD02-59).
 */
export const EndDialog = ({
  window,
  onClose,
}: {
  window: Pick<MaintenanceWindow, 'id'> | undefined;
  onClose: () => void;
}) => {
  const end = useMaintenanceEnd();
  const toast = useToast();
  return (
    <ConfirmDialog
      open={window !== undefined}
      onOpenChange={(next) => {
        if (!next && !end.isPending) onClose();
      }}
      title={t('admin.maintenance.end_title')}
      description={t('admin.maintenance.end_body')}
      destructive
      reason={{
        label: t('admin.sessions.reason'),
        requirement: t('admin.sessions.reason_requirement'),
        minLength: LIMITS.reason.min,
        maxLength: LIMITS.reason.max,
        tooShortMessage: t('admin.sessions.reason_too_short', { min: LIMITS.reason.min }),
        tooLongMessage: t('admin.sessions.reason_too_long', { max: LIMITS.reason.max }),
      }}
      labels={{
        confirm: t('admin.maintenance.end_confirm'),
        cancel: t('admin.maintenance.end_keep'),
      }}
      busy={end.isPending}
      onConfirm={(reason) => {
        if (!window) return;
        end.mutate(
          { id: window.id, reason },
          {
            onSuccess: () => {
              onClose();
              toast.show({ tone: 'success', message: t('admin.maintenance.ended') });
            },
            onError: (failure) => {
              if (isStepUpCancelled(failure)) return;
              onClose();
              const problem = problemOf(failure);
              toast.show({
                tone: 'error',
                message:
                  problem.reason === 'illegal_state'
                    ? t('admin.maintenance.refused_over')
                    : problemMessage(problem),
              });
            },
          },
        );
      }}
    />
  );
};
