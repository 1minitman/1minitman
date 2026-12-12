import { Button, Notice } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { call, problemMessage, problemOf } from '../lib/problem';
import { channelLabel, type CodeChannel } from '../lib/sign-in';
import { BackButton } from './back-button';
import { Frame } from './frame';
import type { PendingSignIn, Step } from './steps';

export interface ConfirmDeviceProps {
  pending: PendingSignIn;
  notice?: string | undefined;
  go: (step: Step) => void;
}

/** The step's way back to L1, for a pending sign-in that ended. */
export const ENDED = new Set(['unauthenticated', 'locked']);

/**
 * L2 Confirm it's you, from the mobile board (GAP-MOD03-82). The channels are the ones the API
 * offers, in its order. The board shows each one's masked address; the API gives that only once
 * a code is sent (`destination_hint`), so the choice shows the channel alone. "I can't use any of
 * these" has no web destination yet (GAP-MOD03-83).
 */
export const ConfirmDevice = ({ pending, notice, go }: ConfirmDeviceProps) => {
  const [channel, setChannel] = useState<CodeChannel>(pending.channels[0] ?? 'email');
  const [message, setMessage] = useState(notice);

  const send = useMutation({
    mutationFn: (chosen: CodeChannel) =>
      call(
        api.POST('/v1/auth/device/start', {
          body: { pending_token: pending.token, channel: chosen },
        }),
      ),
    onSuccess: (sent, chosen) =>
      go({
        kind: 'enterCode',
        pending,
        sent: {
          channel: chosen,
          destinationHint: sent.destination_hint,
          resendAt: sent.resend_at,
          expiresAt: sent.expires_at,
        },
      }),
    onError: (error) => {
      const problem = problemOf(error);
      if (problem.reason === 'locked' && problem.until) {
        go({ kind: 'locked', until: problem.until });
        return;
      }
      if (ENDED.has(problem.reason)) {
        go({ kind: 'signIn', notice: problemMessage(problem) });
        return;
      }
      setMessage(problemMessage(problem));
    },
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (send.isPending) return;
    setMessage(undefined);
    send.mutate(channel);
  };

  return (
    <Frame
      title={t('auth.confirmDevice.title')}
      lead={t('web.auth.confirmDevice.body')}
      step="confirmDevice"
      back={<BackButton onBack={() => go({ kind: 'signIn' })} />}
      data-testid="confirmDevice"
    >
      {message ? (
        <div data-testid="confirmDevice.message">
          <Notice tone="error" title={message} />
        </div>
      ) : null}
      <form noValidate onSubmit={submit} className="flex flex-col gap-4">
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-2 text-body-sm font-bold">{t('auth.confirmDevice.sendBy')}</legend>
          {pending.channels.map((option) => (
            <label
              key={option}
              className="flex min-h-12 items-center gap-3 rounded-md border border-border-strong px-4"
            >
              <input
                type="radio"
                name="channel"
                value={option}
                checked={channel === option}
                onChange={() => setChannel(option)}
                data-testid={`confirmDevice.channel.${option}`}
              />
              {channelLabel(option)}
            </label>
          ))}
        </fieldset>
        <p className="text-body-sm text-fg-2">{t('auth.confirmDevice.alert')}</p>
        <Button type="submit" loading={send.isPending} data-testid="confirmDevice.send">
          {t('auth.confirmDevice.send')}
        </Button>
      </form>
    </Frame>
  );
};
