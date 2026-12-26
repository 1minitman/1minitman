import { Button, Field, Notice, cn, useInvalidSubmit } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { Check, Circle, X } from 'lucide-react';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { api } from '../lib/api';
import { useActionKey } from '../lib/idempotency';
import { t, type MessageKey } from '../lib/i18n';
import { call, problemMessage, problemOf } from '../lib/problem';
import { PasswordInput } from './password-input';
import { isStepUpCancelled, useStepUpRun } from './step-up';
import {
  BRAND_WORD,
  checkPassword,
  emailLocalPart,
  rulesAllow,
  strengthScore,
  type RuleState,
} from './password-rules';

// The contract's bound on the field (AdminPasswordSet). The API's own, shorter limit is not
// sent to the console (GAP-MOD01-22 (d)): it answers `too_long`, worded without a number.
const PASSWORD_MAX = 512;

const STRENGTH: MessageKey[] = [
  'admin.enrol.strength_not_accepted',
  'admin.enrol.strength_weak',
  'admin.enrol.strength_fair',
  'admin.enrol.strength_good',
  'admin.enrol.strength_strong',
];

const RULE_ICON = { met: Check, not_met: X, unchecked: Circle } as const;
const RULE_STATE: Record<RuleState, MessageKey> = {
  met: 'admin.enrol.rule_met',
  not_met: 'admin.enrol.rule_not_met',
  unchecked: 'admin.enrol.rule_unchecked',
};

const Rule = ({ state, children }: { state: RuleState; children: ReactNode }) => {
  const Icon = RULE_ICON[state];
  return (
    <li data-state={state} className={cn('flex items-start gap-2', state === 'met' || 'text-fg-2')}>
      <Icon aria-hidden focusable={false} className="mt-0.5 size-4 shrink-0" />
      <span>
        {children}
        <span className="sr-only"> ({t(RULE_STATE[state])})</span>
      </span>
    </li>
  );
};

export interface NewPasswordFormProps {
  email: string;
  /** `settings.password_min_length` from `GET /me`; null when it could not be read. */
  minLength: number | null;
  submitLabel: string;
  /** Why the button is off, under it. */
  lockedHint?: string;
  /** A second button beside submit (Cancel in a dialog). */
  secondary?: ReactNode;
  onDone: () => void;
}

/**
 * A new password with its live checklist (admin spec A02, rule 17). The checklist is feedback;
 * `POST /me/password` decides, and its field code is shown under the field.
 */
export const NewPasswordForm = ({
  email,
  minLength,
  submitLabel,
  lockedHint,
  secondary,
  onDone,
}: NewPasswordFormProps) => {
  const [password, setPassword] = useState('');
  const [fieldError, setFieldError] = useState<string>();
  const [breached, setBreached] = useState(false);
  const [formError, setFormError] = useState<string>();
  // P-1080 (TRX-856): a password the API refuses moves focus to the field and its message.
  const { focusInvalid } = useInvalidSubmit();
  const rulesId = useId();
  const passwordKey = useActionKey();
  const fresh = useStepUpRun();

  const context = { email, minLength };
  const rules = checkPassword(password, context);
  const score = strengthScore(password, context);
  const allowed = password !== '' && rulesAllow(rules);

  const save = useMutation({
    mutationFn: (value: string) => {
      const body = { password: value };
      // On "Your security" the API may first ask for a fresh check (admin spec A03).
      return fresh(
        () =>
          passwordKey.run(body, (header) =>
            call(api.POST('/admin/v1/me/password', { body, params: { header } })),
          ),
        t('admin.step_up.action_change_password'),
      );
    },
    onSuccess: onDone,
    onError: (error) => {
      // "Confirm it's you" was closed: nothing was done, and the form is as it was.
      if (isStepUpCancelled(error)) return;
      const problem = problemOf(error);
      const code = problem.errors.find((item) => item.path === 'password')?.code;
      const label = t('admin.enrol.new_password');
      if (code === 'breached') {
        setBreached(true);
        setFieldError(t('error.field.breached'));
      } else if (code === 'too_short' && minLength !== null) {
        setFieldError(t('error.field.too_short', { label, min: minLength }));
      } else if (code === 'too_long') {
        setFieldError(t('admin.enrol.password_too_long'));
      } else if (code !== undefined) {
        // `not_allowed` (the e-mail name, the product name or the current password) and any
        // code this screen has no finer wording for.
        setFieldError(t('admin.enrol.password_not_allowed', { word: BRAND_WORD }));
      } else {
        setFormError(problemMessage(problem));
        return;
      }
      focusInvalid();
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!allowed || save.isPending) return;
    setFieldError(undefined);
    setFormError(undefined);
    save.mutate(password);
  };

  return (
    <form noValidate onSubmit={submit} className="flex flex-col gap-4">
      {formError ? <Notice tone="error" title={formError} /> : null}
      <Field
        label={t('admin.enrol.new_password')}
        requirement={t('admin.common.required')}
        required
        error={fieldError}
      >
        {(control) => (
          <PasswordInput
            {...control}
            aria-describedby={[control['aria-describedby'], rulesId].filter(Boolean).join(' ')}
            name="new-password"
            autoComplete="new-password"
            data-testid="password.new"
            value={password}
            readOnly={save.isPending}
            maxLength={PASSWORD_MAX}
            onChange={(event) => {
              setPassword(event.target.value);
              setFieldError(undefined);
              setBreached(false);
            }}
          />
        )}
      </Field>
      <div>
        <div aria-hidden className="flex gap-1">
          {[1, 2, 3, 4].map((bar) => (
            <span
              key={bar}
              className={cn('h-1 flex-1 rounded-sm', bar <= score ? 'bg-inverse-bg' : 'bg-border')}
            />
          ))}
        </div>
        <p className="mt-2 text-body-sm text-fg-2" data-testid="password.strength">
          {t('admin.enrol.strength')} <strong className="text-fg">{t(STRENGTH[score]!)}</strong>.{' '}
          {t('admin.enrol.passphrase_hint')}
        </p>
      </div>
      <ul
        id={rulesId}
        aria-label={t('admin.enrol.rules')}
        data-testid="password.rules"
        className="flex flex-col gap-1 text-body-sm"
      >
        {minLength === null ? null : (
          <Rule state={rules.length}>{t('admin.enrol.rule_length', { min: minLength })}</Rule>
        )}
        <Rule state={rules.email}>
          {t('admin.enrol.rule_email', { name: emailLocalPart(email) })}
        </Rule>
        <Rule state={rules.brand}>{t('admin.enrol.rule_brand', { word: BRAND_WORD })}</Rule>
        <Rule state={breached ? 'not_met' : 'unchecked'}>{t('admin.enrol.rule_breached')}</Rule>
      </ul>
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap gap-2">
          <Button
            type="submit"
            className="flex-1"
            disabled={!allowed}
            loading={save.isPending}
            data-testid="password.submit"
          >
            {submitLabel}
          </Button>
          {secondary}
        </div>
        {!allowed && lockedHint ? <p className="text-body-sm text-fg-2">{lockedHint}</p> : null}
      </div>
    </form>
  );
};
