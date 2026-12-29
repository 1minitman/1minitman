import { Button } from '@1minitman/ui-web';
import { useState } from 'react';
import { t } from '../lib/i18n';
import { clock, minutesUntil } from '../lib/sign-in';
import { Frame } from './frame';
import type { Step } from './steps';
import { useNow } from './use-now';

/**
 * X1 Too many tries, from the mobile board (GAP-MOD03-82): the pause the API set (`locked` with
 * `until`) and a countdown to it, then the board's "You can reset your password now" and its
 * reset button, which opens the password reset (MOD-03-WEB-01b, R1) with the e-mail typed at L1
 * when there is one (P-1252; coordinator, 29 Dec 2026). The button only opens the reset: the pause
 * stays, and the reset keeps its own limits. Its line about a message sent to the member is left
 * out: the API sends none on a lockout (GAP-MOD03-83).
 */
export const Locked = ({
  until,
  email,
  go,
}: {
  until: string;
  /** The e-mail typed at L1, carried to the reset. */
  email?: string | undefined;
  go: (step: Step) => void;
}) => {
  const [minutes] = useState(() => minutesUntil(until, Date.now()));
  const now = useNow(true);
  const left = new Date(until).getTime() - now;
  return (
    <Frame
      title={t('auth.locked.title', { minutes })}
      lead={t('auth.locked.body')}
      step="locked"
      data-testid="locked"
    >
      <p className="flex items-baseline gap-2">
        {/* P-1181: a timer may carry a name (axe `aria-prohibited-attr`); its region is not live,
            so the tick every second is not read out. */}
        <span
          role="timer"
          aria-label={t('auth.locked.timerLabel')}
          className="text-h1 tabular-nums"
          data-testid="locked.timer"
        >
          {clock(left)}
        </span>
        <span className="text-fg-2">{t('auth.locked.until')}</span>
      </p>
      <p data-testid="locked.resetNow">{t('auth.locked.resetNow')}</p>
      <Button
        data-testid="locked.reset"
        onClick={() => go({ kind: 'resetStart', email: email?.trim() || undefined })}
      >
        {t('auth.signIn.resetPassword')}
      </Button>
      <Button variant="secondary" data-testid="locked.back" onClick={() => go({ kind: 'signIn' })}>
        {t('auth.locked.back')}
      </Button>
    </Frame>
  );
};
