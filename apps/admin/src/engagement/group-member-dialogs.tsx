import { Button, Dialog, Field, Select, TextArea, useInvalidSubmit } from '@1minitman/ui-web';
import { useState } from 'react';
import { memberLabel, type AdminGroupMember } from '../lib/group-detail';
import { reasonOk, type AdminGroupRow } from '../lib/groups';
import { t } from '../lib/i18n';
import { MEMBER_ACTION_LABEL } from './group-member-actions';

// A18's detail dialogs (P-0896): transfer to one of the group's active admins, chosen from the
// list the API gives (never typed), and remove a member; each with a typed reason, never
// prefilled.

const Reason = ({
  value,
  onChange,
  shown,
}: {
  value: string;
  onChange: (value: string) => void;
  shown: boolean;
}) => (
  <Field
    label={t('admin.groups.reason')}
    required
    hint={t('admin.groups.reason_hint')}
    error={shown && !reasonOk(value) ? t('admin.groups.reason_error') : undefined}
  >
    {(control) => (
      <TextArea
        {...control}
        value={value}
        maxLength={2000}
        rows={3}
        onChange={(event) => onChange(event.target.value)}
        data-testid="groups.member_reason"
      />
    )}
  </Field>
);

export function TransferDialog({
  group,
  admins,
  busy,
  onConfirm,
  onClose,
}: {
  group: Pick<AdminGroupRow, 'name' | 'owner_nickname'>;
  admins: readonly AdminGroupMember[];
  busy: boolean;
  onConfirm: (member: AdminGroupMember, reason: string) => void;
  onClose: () => void;
}) {
  const [chosen, setChosen] = useState('');
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  const target = admins.find((admin) => admin.user_id === chosen);
  // P-1079 (TRX-855): a refused confirm moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  const confirm = () => {
    setShown(true);
    if (target && reasonOk(reason)) onConfirm(target, reason.trim());
    else focusInvalid();
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={t('admin.groups.transfer')}
      description={t('admin.groups.explain_transfer', {
        name: group.name,
        owner: group.owner_nickname ?? t('admin.groups.no_nickname'),
      })}
      closeLabel={t('admin.common.close')}
      data-testid="groups.transfer_dialog"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t('admin.common.cancel')}
          </Button>
          <Button loading={busy} onClick={confirm} data-testid="groups.transfer_confirm">
            {t('admin.groups.transfer')}
          </Button>
        </>
      }
    >
      <div className="mb-3">
        <Field
          label={t('admin.groups.transfer_to')}
          required
          error={shown && !target ? t('admin.groups.transfer_choose_error') : undefined}
        >
          {(control) => (
            <Select
              {...control}
              value={chosen}
              onChange={(event) => setChosen(event.target.value)}
              data-testid="groups.transfer_to"
            >
              <option value="">{t('admin.groups.transfer_choose')}</option>
              {admins.map((admin) => (
                <option key={admin.user_id} value={admin.user_id}>
                  {memberLabel(admin)}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </div>
      <Reason value={reason} onChange={setReason} shown={shown} />
    </Dialog>
  );
}

export function RemoveMemberDialog({
  group,
  member,
  busy,
  onConfirm,
  onClose,
}: {
  group: Pick<AdminGroupRow, 'name'>;
  member: AdminGroupMember;
  busy: boolean;
  onConfirm: (reason: string) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const [shown, setShown] = useState(false);
  // P-1079 (TRX-855): a refused confirm moves focus to the first field to fix.
  const { focusInvalid } = useInvalidSubmit();
  const confirm = () => {
    setShown(true);
    if (reasonOk(reason)) onConfirm(reason.trim());
    else focusInvalid();
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={t(MEMBER_ACTION_LABEL['remove-member'])}
      description={t('admin.groups.explain_remove_member', {
        name: group.name,
        member: memberLabel(member),
      })}
      closeLabel={t('admin.common.close')}
      data-testid="groups.remove_member_dialog"
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {t('admin.common.cancel')}
          </Button>
          <Button
            variant="destructive"
            loading={busy}
            onClick={confirm}
            data-testid="groups.remove_member_confirm"
          >
            {t(MEMBER_ACTION_LABEL['remove-member'])}
          </Button>
        </>
      }
    >
      <Reason value={reason} onChange={setReason} shown={shown} />
    </Dialog>
  );
}
