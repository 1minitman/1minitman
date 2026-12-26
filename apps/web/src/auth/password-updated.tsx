import { Button, Notice } from '@1minitman/ui-web';
import { useMutation } from '@tanstack/react-query';
import { api } from '../lib/api';
import { t } from '../lib/i18n';
import { applyMemberLocale } from '../lib/locale';
import { call, problemMessage, problemOf } from '../lib/problem';
import { Frame } from './frame';
import type { Step } from './steps';

/**
 * R4 Password updated, from the mobile board (GAP-MOD03-84). The reset signed this browser in and
 * ended every other session; the API sends the confirmation (N19). "On this device" is the web's
 * provisional wording for the board's "on this phone" (GAP-MOD03-85).
 */
export const PasswordUpdated = ({ go }: { go: (step: Step) => void }) => {
  const me = useMutation({
    mutationFn: () => call(api.GET('/v1/me')),
    onSuccess: (answer) => {
      applyMemberLocale(answer);
      go({ kind: 'home', accountStatus: answer.status });
    },
  });
  return (
    <Frame
      title={t('auth.passwordUpdated.title')}
      lead={t('web.auth.passwordUpdated.body')}
      step="resetDone"
      data-testid="passwordUpdated"
    >
      <p className="text-body-sm text-fg-2" data-testid="passwordUpdated.confirmation">
        {t('auth.passwordUpdated.confirmation')}
      </p>
      {me.isError ? (
        <div data-testid="passwordUpdated.message">
          <Notice tone="error" title={problemMessage(problemOf(me.error))} />
        </div>
      ) : null}
      <Button
        loading={me.isPending}
        data-testid="passwordUpdated.continue"
        onClick={() => me.mutate()}
      >
        {t('auth.passwordUpdated.continue')}
      </Button>
    </Frame>
  );
};
