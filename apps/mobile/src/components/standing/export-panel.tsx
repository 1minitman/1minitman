import { Button, Text, TextField } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Linking, Pressable, View } from 'react-native';
import { ErrorText } from '@/components/feedback';
import {
  DATA_EXPORT_KEY,
  dataExportCalls,
  downloadUrlOf,
  type DataExport,
} from '@/lib/data-export';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { uuidv7 } from '@/lib/id';
import { errorText, useTranslate } from '@/lib/i18n';
import { useRetryWait } from '@/lib/use-wait';
import { WaitBox } from '@/components/wait-box';
import { needsReauth, reauthCalls } from '@/lib/reauth';
import { endDateOf } from '@/lib/standing';

type Action = 'request' | 'download';
type Mode = 'password' | 'code';

/**
 * Download-link refusals that mean the copy shown as ready is not (P-1028 (TRX-804) M13): 410
 * `expired`, 409 `illegal_state` (no longer ready) and 404 (none). The latest export is read
 * again, so the panel stops offering Download and a new copy can be requested.
 */
const LINK_ENDED: ReadonlySet<string> = new Set(['expired', 'illegal_state', 'not_found']);

/**
 * H6's "Download my data" (P-0728, TRX-506; closes GAP-MOD05-23): the latest export's state, a
 * request, and the download once ready, inside H6 because a suspended or banned member cannot reach
 * LG6 (coordinator, 21 Dec 2026). Both calls need a recent re-authentication: when the API asks,
 * the panel asks for the password, or a code e-mailed on request (the link is always shown: H6
 * cannot read the sign-in methods), then repeats the call, the request with the same
 * `Idempotency-Key`. The password lives only in the field and is cleared after each try. A link
 * opens only when it is https on the object store (`downloadUrlOf`).
 */
export const ExportPanel = ({
  locale,
  contact,
  online,
}: {
  locale: string;
  contact: string | null;
  online: boolean;
}) => {
  const t = useTranslate();
  const queryClient = useQueryClient();
  const latest = useQuery({ queryKey: DATA_EXPORT_KEY, queryFn: dataExportCalls.latest });
  const [key, setKey] = useState(() => uuidv7());
  const [pending, setPending] = useState<Action | null>(null);
  const [mode, setMode] = useState<Mode>('password');
  const [secret, setSecret] = useState('');
  const [codeHint, setCodeHint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // P-1012 (X3): a wrong password or code is said on the field; a pause, a cooldown or a 429
  // holds Confirm and Send code, with the countdown drawn for a pause or a cooldown.
  const [secretError, setSecretError] = useState<string | null>(null);
  const wait = useRetryWait();
  const [countdown, setCountdown] = useState(false);

  const say = (thrown: unknown, onSecret = false) => {
    const failure = toAppError(thrown);
    setCountdown(wait.holdFor(failure) && failure.until !== null);
    if (onSecret && (failure.reason === 'invalid_credentials' || failure.reason === 'code_wrong')) {
      setSecretError(errorText(t, failure));
    } else setError(errorText(t, failure));
  };

  const perform = async (action: Action) => {
    if (action === 'request') {
      const made = await dataExportCalls.request(key);
      queryClient.setQueryData<DataExport | null>(DATA_EXPORT_KEY, made);
      setKey(uuidv7());
      return;
    }
    const url = downloadUrlOf(await dataExportCalls.downloadLink());
    if (!url) {
      setError(t('h6.export.badLink'));
      return;
    }
    await Linking.openURL(url);
  };

  const run = async (action: Action) => {
    setBusy(true);
    setError(null);
    try {
      await perform(action);
      setPending(null);
    } catch (thrown) {
      if (needsReauth(thrown)) setPending(action);
      else {
        if (action === 'download' && LINK_ENDED.has(toAppError(thrown).reason)) {
          setPending(null);
          void queryClient.invalidateQueries({ queryKey: DATA_EXPORT_KEY });
        }
        say(thrown);
      }
    } finally {
      setBusy(false);
    }
  };

  const reauthenticate = async () => {
    if (!pending) return;
    const value = secret;
    setSecret('');
    setBusy(true);
    setError(null);
    setSecretError(null);
    try {
      await (mode === 'password' ? reauthCalls.password(value) : reauthCalls.code(value));
    } catch (thrown) {
      setBusy(false);
      say(thrown, true);
      return;
    }
    setBusy(false);
    await run(pending);
  };

  const sendCode = async () => {
    setBusy(true);
    setError(null);
    try {
      const sent = await reauthCalls.start();
      setMode('code');
      setSecret('');
      setCodeHint(sent.destination_hint);
    } catch (thrown) {
      say(thrown);
    } finally {
      setBusy(false);
    }
  };

  const current = latest.data;
  const status = current?.status ?? null;
  const canRequest = status === null || status === 'expired' || status === 'failed';

  const line = (() => {
    if (!current) return null;
    switch (current.status) {
      case 'requested':
      case 'building':
        return t('h6.export.preparing');
      case 'ready':
        return current.link_expires_at
          ? fillMessage(t('h6.export.ready'), {
              date: endDateOf(current.link_expires_at, locale),
            })
          : t('h6.export.readyNoDate');
      case 'held':
        return contact
          ? fillMessage(t('h6.export.held'), { email: contact })
          : t('h6.export.heldNoEmail');
      case 'expired':
        return t('h6.export.expired');
      case 'failed':
        return t('h6.export.failed');
    }
  })();

  return (
    <View className="gap-2" testID="h6.export.panel">
      <Text variant="title">{t('h6.export')}</Text>
      {line ? (
        <Text muted testID="h6.export.status">
          {line}
        </Text>
      ) : null}
      {latest.error ? (
        // P-1028 (TRX-804): the read's own refusal, not always `error.internal`.
        <ErrorText testID="h6.export.loadError">{errorText(t, toAppError(latest.error))}</ErrorText>
      ) : null}

      {pending ? (
        <View className="gap-2" testID="h6.reauth">
          <Text>
            {mode === 'password'
              ? t('h6.reauth.password')
              : codeHint
                ? fillMessage(t('h6.reauth.code'), { destination: codeHint })
                : t('h6.reauth.codeNoHint')}
          </Text>
          <TextField
            label={t(mode === 'password' ? 'h6.reauth.passwordLabel' : 'h6.reauth.codeLabel')}
            value={secret}
            onChangeText={(next) => {
              setSecret(next);
              setSecretError(null);
            }}
            error={secretError}
            secure={mode === 'password'}
            autoComplete={mode === 'password' ? 'current-password' : 'one-time-code'}
            textContentType={mode === 'password' ? 'password' : 'oneTimeCode'}
            keyboardType={mode === 'password' ? 'default' : 'number-pad'}
            maxLength={mode === 'password' ? 1024 : 16}
            testID="h6.reauth.secret"
          />
          <Button
            label={t('h6.reauth.confirm')}
            onPress={() => void reauthenticate()}
            disabled={busy || wait.waiting || !online || secret.trim() === ''}
            testID="h6.reauth.confirm"
          />
          <Pressable
            accessibilityRole="button"
            onPress={() => void sendCode()}
            disabled={busy || wait.waiting || !online}
            className="min-h-11 justify-center"
            testID="h6.reauth.sendCode"
          >
            <Text className="text-fg underline">
              {t(mode === 'password' ? 'h6.reauth.sendCode' : 'h6.reauth.resendCode')}
            </Text>
          </Pressable>
          <Button
            label={t('h6.appeal.cancel')}
            variant="ghost"
            onPress={() => {
              setPending(null);
              setSecret('');
              setError(null);
            }}
            testID="h6.reauth.cancel"
          />
        </View>
      ) : canRequest ? (
        <Button
          label={t('h6.export.request')}
          variant="secondary"
          onPress={() => void run('request')}
          disabled={busy || !online || latest.isPending}
          testID="h6.export.request"
        />
      ) : status === 'ready' ? (
        <Button
          label={t('h6.export.download')}
          variant="secondary"
          onPress={() => void run('download')}
          disabled={busy || !online}
          testID="h6.export.download"
        />
      ) : null}

      {error && countdown && wait.waiting ? (
        <WaitBox message={error} secondsLeft={wait.secondsLeft} testID="h6.export.wait" />
      ) : error ? (
        <ErrorText testID="h6.export.error">{error}</ErrorText>
      ) : null}
    </View>
  );
};
