import { ConfirmDialog, Notice, StatusBadge, useToast } from '@1minitman/ui-web';
import { adminName, hoursLeft, LIMITS, shortId, type Approval } from '../lib/rbac';
import { t } from '../lib/i18n';
import type { Flag } from '../lib/flags';
import { ViewRequest } from '../access/rbac-ui';
import type { Crumb } from '../shell/page-title';
import { flagRefusal, isStepUpCancelled, useFlagWrite } from './flag-queries';

// The parts the A31a list, the A31b editor and the A31k phone list share (MOD-02-ADM-01a).

/** "Platform & Config ›" then the page's own crumbs, as on every A31 board. */
export const platformCrumbs = (...rest: Crumb[]): Crumb[] => [
  { label: t('admin.nav.group_platform_and_config'), to: '/platform/flags' },
  ...rest,
];

/** On is solid, Off is soft: the state is in the words and the shape, never colour alone. */
export const FlagStatusBadge = ({ enabled }: { enabled: boolean }) => (
  <StatusBadge form={enabled ? 'solid' : 'soft'}>
    {t(enabled ? 'admin.flags.status_on' : 'admin.flags.status_off')}
  </StatusBadge>
);

export const FlagTypeBadge = ({ isKillSwitch }: { isKillSwitch: boolean }) => (
  <StatusBadge form={isKillSwitch ? 'outline' : 'soft'}>
    {t(isKillSwitch ? 'admin.flags.type_kill' : 'admin.flags.type_standard')}
  </StatusBadge>
);

export const PendingBadge = () => (
  <StatusBadge form="dashed">{t('admin.flags.pending')}</StatusBadge>
);

/** Each request still waiting on a flag: who sent it, when it expires, and a link to it. */
export const FlagPendingNotices = ({
  requests,
  names,
  onlyMine,
}: {
  requests: readonly Approval[];
  names: ReadonlyMap<string, string>;
  onlyMine: boolean;
}) =>
  requests.length === 0 ? null : (
    <div className="mb-4 flex flex-col gap-2" data-testid="flags.pending">
      {requests.map((request) => (
        <Notice
          key={request.id}
          tone="warning"
          title={t(onlyMine ? 'admin.flags.pending_title_mine' : 'admin.flags.pending_title')}
          action={<ViewRequest id={request.id} />}
        >
          {t('admin.flags.pending_sentence', {
            admin: adminName(request.requested_by, names),
            hours: hoursLeft(request.expires_at),
          })}{' '}
          · <span className="font-mono">{shortId(request.id)}</span>
        </Notice>
      ))}
    </div>
  );

/**
 * "Turn off now?": a kill switch that is on goes off at once, with a reason and "Confirm it's
 * you" (rule 7). The API tells the super admins and leaves them a review item (GAP-MOD02-19).
 */
export const KillDialog = ({
  flag,
  onClose,
  onKilled,
}: {
  flag: Pick<Flag, 'key'> | undefined;
  onClose: () => void;
  onKilled?: () => void;
}) => {
  const write = useFlagWrite();
  const toast = useToast();
  const values = { key: flag?.key ?? '' };
  return (
    <ConfirmDialog
      open={flag !== undefined}
      onOpenChange={(next) => {
        if (!next && !write.isPending) onClose();
      }}
      title={t('admin.flags.kill_title', values)}
      description={t('admin.flags.kill_body', values)}
      note={t('admin.flags.kill_note')}
      destructive
      reason={{
        label: t('admin.sessions.reason'),
        requirement: t('admin.sessions.reason_requirement'),
        minLength: LIMITS.reason.min,
        maxLength: LIMITS.reason.max,
        tooShortMessage: t('admin.sessions.reason_too_short', { min: LIMITS.reason.min }),
        tooLongMessage: t('admin.sessions.reason_too_long', { max: LIMITS.reason.max }),
      }}
      labels={{ confirm: t('admin.flags.kill_confirm'), cancel: t('admin.flags.kill_keep') }}
      busy={write.isPending}
      onConfirm={(reason) => {
        if (!flag) return;
        write.mutate(
          { op: 'kill', flag, reason },
          {
            onSuccess: () => {
              onClose();
              toast.show({ tone: 'success', message: t('admin.flags.killed', values) });
              onKilled?.();
            },
            onError: (failure) => {
              if (isStepUpCancelled(failure)) return;
              onClose();
              toast.show({ tone: 'error', message: flagRefusal(failure) });
            },
          },
        );
      }}
    />
  );
};
