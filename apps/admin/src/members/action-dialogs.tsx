import {
  APP_LOCALES,
  CLEARABLE_PROFILE_FIELDS,
  COMP_PLANS,
  ADMIN_CREDIT_REASONS,
  RESTRICTION_SCOPES,
} from '@1minitman/contracts';
import {
  Button,
  Checkbox,
  ConfirmDialog,
  Field,
  Notice,
  Select,
  TextInput,
  useToast,
} from '@1minitman/ui-web';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRef, useState, type ReactNode } from 'react';
import { useHolds } from '../access/rbac-queries';
import { SentNotices, useSent } from '../access/rbac-ui';
import { isStepUpCancelled, useStepUp } from '../auth/step-up';
import { api } from '../lib/api';
import { t, type MessageKey } from '../lib/i18n';
import { useActionKey } from '../lib/idempotency';
import {
  APPROVAL_ACTIONS,
  availableActions,
  endOfDay,
  liveOf,
  permanentAllowed,
  reasonsFor,
  type ActionKey,
  type MemberState,
} from '../lib/member-actions';
import { call, problemMessage, problemOf } from '../lib/problem';
import { LIMITS } from '../lib/rbac';
import { sanctionOptionsQuery } from './member360-queries';

// A11 (MOD-05-ADM-03, P-0690; MOD-05 plan §3.2 A11, §4.1, §5): the Actions menu of the A10
// header and one dialog per action. Every write takes a reason and an Idempotency-Key, and goes
// through step-up when the API asks for it. Reasons come from the member's sanction options
// (P-0695) and are listed by the server's `allowed_actions` only: an under-18 reason is offered
// in the Ban dialog alone (rule 15). Ban and unban go to a second admin ("Sent for approval").
// No action writes text into the member's bio, prompts or messages (rule 8).

const label = (action: ActionKey) => t(`admin.member_actions.action_${action}` as MessageKey);

/** Fields a dialog collects besides the reason. */
interface Draft {
  reasonCode: string;
  scope: string[];
  duration: string;
  endsOn: string;
  days: string;
  creditDays: string;
  firstName: string;
  lastName: string;
  locale: string;
  country: string;
  fields: string[];
  plan: string;
  creditReason: string;
}

const EMPTY: Draft = {
  reasonCode: '',
  scope: [...RESTRICTION_SCOPES],
  duration: '',
  endsOn: '',
  days: '',
  creditDays: '',
  firstName: '',
  lastName: '',
  locale: '',
  country: '',
  fields: [],
  plan: '',
  creditReason: '',
};

/** The actions with their own dialog here; "Resolve duplicate" has its own (P-0696). */
type DialogAction = Exclude<ActionKey, 'resolve_duplicate'>;

/** The request of an action: method, path and body (the reason added at confirm). */
const requestOf = (
  action: DialogAction,
  memberId: string,
  member: MemberState,
  draft: Draft,
): { method: 'POST' | 'PATCH'; path: string; body: Record<string, unknown> } => {
  const base = `/admin/v1/members/${memberId}`;
  const num = (value: string) => (value === '' ? undefined : Number(value));
  const credit = num(draft.creditDays);
  switch (action) {
    case 'restrict': {
      const body: Record<string, unknown> = { reason_code: draft.reasonCode, scope: draft.scope };
      if (draft.duration === 'custom') body.ends_at = endOfDay(draft.endsOn);
      else if (draft.duration !== '') body.duration_hours = Number(draft.duration);
      return { method: 'POST', path: `${base}/restrictions`, body };
    }
    case 'lift_restriction':
      return {
        method: 'POST',
        path: `${base}/restrictions/${liveOf(member, 'restricted')?.id ?? ''}/lift`,
        body: credit ? { credit_days: credit } : {},
      };
    case 'suspend':
      return {
        method: 'POST',
        path: `${base}/suspensions`,
        body: {
          reason_code: draft.reasonCode,
          ...(draft.days ? { days: Number(draft.days) } : {}),
        },
      };
    case 'lift_suspension':
      return {
        method: 'POST',
        path: `${base}/suspensions/${liveOf(member, 'suspended')?.id ?? ''}/lift`,
        body: credit ? { credit_days: credit } : {},
      };
    case 'ban':
      return { method: 'POST', path: `${base}/bans`, body: { reason_code: draft.reasonCode } };
    case 'unban':
      return {
        method: 'POST',
        path: `${base}/bans/${liveOf(member, 'banned')?.id ?? ''}/lift`,
        body: {},
      };
    case 'hide':
      return { method: 'POST', path: `${base}/profile/hide`, body: {} };
    case 'revoke_sessions':
      return { method: 'POST', path: `${base}/sessions/revoke`, body: {} };
    case 'rectify':
      return {
        method: 'PATCH',
        path: base,
        body: {
          ...(draft.firstName ? { first_name: draft.firstName } : {}),
          ...(draft.lastName ? { last_name: draft.lastName } : {}),
          ...(draft.locale ? { locale: draft.locale } : {}),
          ...(draft.country ? { country: draft.country.toUpperCase() } : {}),
        },
      };
    case 'nickname_reset':
      return { method: 'POST', path: `${base}/nickname/reset`, body: {} };
    case 'content_clear':
      return {
        method: 'POST',
        path: `${base}/content/clear`,
        body: { fields: draft.fields, reason_code: draft.reasonCode },
      };
    case 'grant':
      return {
        method: 'POST',
        path: `${base}/grants`,
        body: { plan: draft.plan, ends_at: endOfDay(draft.endsOn) },
      };
    case 'credit':
      return {
        method: 'POST',
        path: `${base}/credits`,
        body: { days: Number(draft.creditDays), credit_reason: draft.creditReason },
      };
  }
};

/**
 * P-1016 (A11): what the action's body still lacks, checked before anything is sent, so the API's
 * 422 (AdminRestrictionCreate, MemberGrantCreate, MemberCreditCreate…) is not the first to say so.
 */
export const draftProblem = (action: DialogAction, draft: Draft): MessageKey | undefined => {
  const needsCode = ['restrict', 'suspend', 'ban', 'content_clear'].includes(action);
  if (needsCode && draft.reasonCode === '') return 'admin.member_actions.need_reason_code';
  if (action === 'restrict') {
    if (draft.scope.length === 0) return 'admin.member_actions.need_scope';
    if (draft.duration === 'custom' && draft.endsOn === '') return 'admin.member_actions.need_end';
  }
  if (action === 'content_clear' && draft.fields.length === 0) {
    return 'admin.member_actions.need_fields';
  }
  if (action === 'grant') {
    if (draft.plan === '') return 'admin.member_actions.need_plan';
    if (draft.endsOn === '') return 'admin.member_actions.need_end';
  }
  if (action === 'credit') {
    const days = Number(draft.creditDays);
    if (draft.creditDays === '' || !Number.isInteger(days) || days < 1) {
      return 'admin.member_actions.need_days';
    }
    if (draft.creditReason === '') return 'admin.member_actions.need_credit_reason';
  }
  if (
    action === 'rectify' &&
    !draft.firstName &&
    !draft.lastName &&
    !draft.locale &&
    !draft.country
  ) {
    return 'admin.member_actions.need_change';
  }
  return undefined;
};

export function MemberActions({
  memberId,
  member,
  wide,
  online,
  onResolveDuplicate,
}: {
  memberId: string;
  member: MemberState;
  wide: boolean;
  online: boolean;
  /** Opens the duplicate dialog (P-0696), which the page holds: identity links open it too. */
  onResolveDuplicate?: () => void;
}) {
  const { holds } = useHolds();
  const actions = availableActions(holds, member, { wide, online }).filter(
    (item) => item !== 'resolve_duplicate' || onResolveDuplicate !== undefined,
  );
  const [open, setOpen] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const [action, setAction] = useState<DialogAction | undefined>();
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [busy, setBusy] = useState(false);
  const { sent, add } = useSent();
  const toast = useToast();
  const stepUp = useStepUp();
  const key = useActionKey();
  const queryClient = useQueryClient();
  const sanctioning =
    action === 'restrict' || action === 'suspend' || action === 'ban' || action === 'content_clear';
  const options = useQuery({ ...sanctionOptionsQuery(memberId), enabled: sanctioning });
  const set = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));

  if (actions.length === 0) return <SentNotices sent={sent} />;

  const confirm = async (reason: string) => {
    if (!action) return;
    const missing = draftProblem(action, draft);
    if (missing) {
      toast.show({ tone: 'error', message: t(missing) });
      return;
    }
    const request = requestOf(action, memberId, member, draft);
    const body = { ...request.body, reason };
    setBusy(true);
    try {
      const answer = (await stepUp.run(
        () =>
          key.run(body, (header) =>
            call(
              (request.method === 'PATCH' ? api.PATCH : api.POST)(
                request.path as never,
                {
                  params: { header },
                  body,
                } as never,
              ),
            ),
          ),
        label(action),
      )) as { approval_id?: string; expires_at?: string };
      setAction(undefined);
      if (APPROVAL_ACTIONS.has(action) && answer.approval_id && answer.expires_at) {
        add([{ approval_id: answer.approval_id, expires_at: answer.expires_at }]);
      } else {
        toast.show({
          tone: 'success',
          message: t('admin.member_actions.done', { action: label(action) }),
        });
      }
      await queryClient.invalidateQueries({ queryKey: ['members', '360', memberId] });
    } catch (error) {
      if (!isStepUpCancelled(error)) {
        const problem = problemOf(error);
        toast.show({ tone: 'error', message: problemMessage(problem) });
        // P-1016 (A5): a refusal because the member's state changed (already restricted, already
        // lifted) reads the member again, so the header and the Actions menu stop offering it.
        if (problem.reason === 'illegal_state' || problem.reason === 'not_found') {
          setAction(undefined);
          await queryClient.invalidateQueries({ queryKey: ['members', '360', memberId] });
        }
      }
    } finally {
      setBusy(false);
    }
  };

  const reasons =
    sanctioning && options.data
      ? reasonsFor(action as 'restrict' | 'suspend' | 'ban' | 'content_clear', options.data.reasons)
      : [];
  const chosen = reasons.find((reason) => reason.code === draft.reasonCode);

  let fields: ReactNode = null;
  if (sanctioning) {
    fields = (
      <Field
        label={t('admin.member_actions.reason_code')}
        requirement={t('admin.common.required')}
        required
      >
        {(control) => (
          <Select
            {...control}
            value={draft.reasonCode}
            onChange={(event) => set({ reasonCode: event.target.value })}
            data-testid="member_actions.reason_code"
          >
            <option value="">{t('admin.member_actions.choose')}</option>
            {reasons.map((reason) => (
              <option key={reason.code} value={reason.code}>
                {reason.code}
              </option>
            ))}
          </Select>
        )}
      </Field>
    );
  }
  const extra: ReactNode =
    action === 'restrict' ? (
      <>
        <fieldset>
          <legend className="text-body-sm font-bold">{t('admin.member_actions.scope')}</legend>
          {RESTRICTION_SCOPES.map((scope) => (
            <label key={scope} className="flex items-center gap-1 text-body-sm">
              <Checkbox
                checked={draft.scope.includes(scope)}
                onChange={(event) =>
                  set({
                    scope: event.target.checked
                      ? RESTRICTION_SCOPES.filter((s) => s === scope || draft.scope.includes(s))
                      : draft.scope.filter((s) => s !== scope),
                  })
                }
                data-testid={`member_actions.scope-${scope}`}
              />
              {scope.replace(/_/g, ' ')}
            </label>
          ))}
        </fieldset>
        <Field label={t('admin.member_actions.duration')}>
          {(control) => (
            <Select
              {...control}
              value={draft.duration}
              onChange={(event) => set({ duration: event.target.value })}
              data-testid="member_actions.duration"
            >
              <option value="">{t('admin.member_actions.no_end')}</option>
              {(options.data?.durations.restrict_hours ?? []).map((hours) => (
                <option key={hours} value={hours}>
                  {t('admin.member_actions.hours', { hours })}
                </option>
              ))}
              <option value="custom">{t('admin.member_actions.custom_end')}</option>
            </Select>
          )}
        </Field>
        {draft.duration === 'custom' ? (
          <Field
            label={t('admin.member_actions.ends_on')}
            required
            requirement={t('admin.common.required')}
          >
            {(control) => (
              <TextInput
                {...control}
                type="date"
                value={draft.endsOn}
                onChange={(event) => set({ endsOn: event.target.value })}
              />
            )}
          </Field>
        ) : null}
      </>
    ) : action === 'suspend' ? (
      <Field label={t('admin.member_actions.days')}>
        {(control) => (
          <Select
            {...control}
            value={draft.days}
            onChange={(event) => set({ days: event.target.value })}
            data-testid="member_actions.days"
          >
            {permanentAllowed(chosen) ? (
              <option value="">{t('admin.member_actions.permanent')}</option>
            ) : (
              <option value="">{t('admin.member_actions.choose')}</option>
            )}
            {(options.data?.durations.suspend_days ?? []).map((days) => (
              <option key={days} value={days}>
                {t('admin.member_actions.day_count', { days })}
              </option>
            ))}
          </Select>
        )}
      </Field>
    ) : action === 'lift_restriction' || action === 'lift_suspension' ? (
      <Field
        label={t('admin.member_actions.credit_days')}
        hint={t('admin.member_actions.credit_days_hint')}
      >
        {(control) => (
          <TextInput
            {...control}
            type="number"
            min={1}
            max={366}
            value={draft.creditDays}
            onChange={(event) => set({ creditDays: event.target.value })}
          />
        )}
      </Field>
    ) : action === 'rectify' ? (
      <>
        <Field label={t('admin.member_actions.first_name')}>
          {(control) => (
            <TextInput
              {...control}
              value={draft.firstName}
              maxLength={60}
              onChange={(event) => set({ firstName: event.target.value })}
            />
          )}
        </Field>
        <Field label={t('admin.member_actions.last_name')}>
          {(control) => (
            <TextInput
              {...control}
              value={draft.lastName}
              maxLength={60}
              onChange={(event) => set({ lastName: event.target.value })}
            />
          )}
        </Field>
        <Field label={t('admin.member_actions.locale')}>
          {(control) => (
            <Select
              {...control}
              value={draft.locale}
              onChange={(event) => set({ locale: event.target.value })}
            >
              <option value="">{t('admin.member_actions.unchanged')}</option>
              {APP_LOCALES.map((locale) => (
                <option key={locale} value={locale}>
                  {locale}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field label={t('admin.member_actions.country')}>
          {(control) => (
            <TextInput
              {...control}
              value={draft.country}
              maxLength={2}
              onChange={(event) => set({ country: event.target.value })}
            />
          )}
        </Field>
        <p className="text-body-sm text-fg-2">{t('admin.member_actions.rectify_note')}</p>
      </>
    ) : action === 'content_clear' ? (
      <fieldset>
        <legend className="text-body-sm font-bold">{t('admin.member_actions.clear_fields')}</legend>
        {CLEARABLE_PROFILE_FIELDS.map((field) => (
          <label key={field} className="flex items-center gap-1 text-body-sm">
            <Checkbox
              checked={draft.fields.includes(field)}
              onChange={(event) =>
                set({
                  fields: event.target.checked
                    ? [...draft.fields, field]
                    : draft.fields.filter((f) => f !== field),
                })
              }
              data-testid={`member_actions.clear-${field}`}
            />
            {field.replace(/_/g, ' ')}
          </label>
        ))}
      </fieldset>
    ) : action === 'grant' ? (
      <>
        <Field
          label={t('admin.member_actions.plan')}
          required
          requirement={t('admin.common.required')}
        >
          {(control) => (
            <Select
              {...control}
              value={draft.plan}
              onChange={(event) => set({ plan: event.target.value })}
            >
              <option value="">{t('admin.member_actions.choose')}</option>
              {COMP_PLANS.map((plan) => (
                <option key={plan} value={plan}>
                  {plan}
                </option>
              ))}
            </Select>
          )}
        </Field>
        <Field
          label={t('admin.member_actions.ends_on')}
          required
          requirement={t('admin.common.required')}
        >
          {(control) => (
            <TextInput
              {...control}
              type="date"
              value={draft.endsOn}
              onChange={(event) => set({ endsOn: event.target.value })}
            />
          )}
        </Field>
      </>
    ) : action === 'credit' ? (
      <>
        <Field
          label={t('admin.member_actions.credit_days')}
          required
          requirement={t('admin.common.required')}
        >
          {(control) => (
            <TextInput
              {...control}
              type="number"
              min={1}
              max={366}
              value={draft.creditDays}
              onChange={(event) => set({ creditDays: event.target.value })}
            />
          )}
        </Field>
        <Field
          label={t('admin.member_actions.credit_reason')}
          required
          requirement={t('admin.common.required')}
        >
          {(control) => (
            <Select
              {...control}
              value={draft.creditReason}
              onChange={(event) => set({ creditReason: event.target.value })}
            >
              <option value="">{t('admin.member_actions.choose')}</option>
              {ADMIN_CREDIT_REASONS.map((reason) => (
                <option key={reason} value={reason}>
                  {reason.replace(/_/g, ' ')}
                </option>
              ))}
            </Select>
          )}
        </Field>
      </>
    ) : null;

  return (
    <div
      className="flex flex-col items-end gap-2"
      data-testid="member_actions"
      // P-1080 (TRX-856): Escape closes the open list and puts focus back on its button, as
      // the user menu does.
      onKeyDown={(event) => {
        if (!open || event.key !== 'Escape') return;
        event.stopPropagation();
        setOpen(false);
        toggle.current?.focus();
      }}
    >
      <Button
        variant="secondary"
        size="compact"
        aria-expanded={open}
        aria-controls="member-actions-list"
        ref={toggle}
        onClick={() => setOpen((current) => !current)}
        data-testid="member_actions.open"
      >
        {t('admin.member_actions.menu')}
      </Button>
      {open ? (
        <ul
          id="member-actions-list"
          className="flex flex-col gap-1 rounded-md border border-line p-2"
        >
          {actions.map((item) => (
            <li key={item}>
              <Button
                variant="ghost"
                size="compact"
                onClick={() => {
                  setOpen(false);
                  // P-1079 (TRX-855): the list closes with this item, so the Actions button is
                  // the opener the action's dialog gives focus back to when it closes.
                  toggle.current?.focus();
                  if (item === 'resolve_duplicate') {
                    onResolveDuplicate?.();
                    return;
                  }
                  setDraft(EMPTY);
                  setAction(item);
                }}
                data-testid={`member_actions.${item}`}
              >
                {label(item)}
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <SentNotices sent={sent} />
      <ConfirmDialog
        open={action !== undefined}
        onOpenChange={(next) => {
          if (!next && !busy) setAction(undefined);
        }}
        title={action ? label(action) : ''}
        description={action ? t(`admin.member_actions.body_${action}` as MessageKey) : ''}
        {...(action && APPROVAL_ACTIONS.has(action) ? { note: t('admin.rbac.approval_note') } : {})}
        destructive={
          action === 'ban' ||
          action === 'suspend' ||
          action === 'restrict' ||
          action === 'revoke_sessions'
        }
        reason={{
          label: t('admin.sessions.reason'),
          requirement: t('admin.sessions.reason_requirement'),
          minLength: LIMITS.reason.min,
          maxLength: LIMITS.reason.max,
          tooShortMessage: t('admin.sessions.reason_too_short', { min: LIMITS.reason.min }),
          tooLongMessage: t('admin.sessions.reason_too_long', { max: LIMITS.reason.max }),
        }}
        labels={{
          confirm:
            action && APPROVAL_ACTIONS.has(action)
              ? t('admin.rbac.send_for_approval')
              : action
                ? label(action)
                : '',
          cancel: t('admin.common.cancel'),
        }}
        busy={busy}
        onConfirm={(reason) => void confirm(reason)}
      >
        {sanctioning && options.isError ? (
          <Notice tone="error" title={t('admin.member_actions.options_failed')} />
        ) : null}
        {fields}
        {chosen ? (
          <p className="text-body-sm text-fg-2" data-testid="member_actions.message_key">
            {t('admin.member_actions.member_message', { key: chosen.member_message_key })}
            {chosen.suggestion
              ? ` · ${t('admin.member_actions.ladder', { action: chosen.suggestion.step.action, prior: chosen.suggestion.prior })}`
              : ''}
          </p>
        ) : null}
        {extra}
      </ConfirmDialog>
    </div>
  );
}
