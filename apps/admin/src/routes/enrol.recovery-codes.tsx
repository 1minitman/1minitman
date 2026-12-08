import { Button, Checkbox } from '@1minitman/ui-web';
import { Link, createFileRoute, redirect } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { AuthFrame } from '../auth/auth-frame';
import { RecoveryCodes } from '../auth/recovery-codes';
import { Stepper } from '../auth/stepper';
import { requireSession } from '../lib/guard';
import { t } from '../lib/i18n';
import { freshRecoveryCodes, setFreshRecoveryCodes } from '../lib/session';

// Admin spec A02: the ten codes, shown once after the first factor. They exist only in this
// tab's memory; opened without them (a reload, a typed address) the page sends the admin to
// "Your security", where a new set can be made.
export const Route = createFileRoute('/enrol/recovery-codes')({
  beforeLoad: async ({ context }) => {
    await requireSession(context.queryClient);
    if (!freshRecoveryCodes()) throw redirect({ to: '/account/security' });
  },
  component: SaveCodes,
});

function SaveCodes() {
  const [codes] = useState(freshRecoveryCodes);
  const [saved, setSaved] = useState(false);
  const [finished, setFinished] = useState(false);
  const checkId = useId();

  if (finished) {
    return (
      <AuthFrame
        title={t('admin.enrol.done_title')}
        lead={t('admin.enrol.done_body')}
        step="done"
        before={<Stepper current="done" />}
        data-testid="enrol.done"
      >
        <Button asChild>
          <Link to="/overview" data-testid="enrol.open-console">
            {t('admin.enrol.open_console')}
          </Link>
        </Button>
      </AuthFrame>
    );
  }

  return (
    <AuthFrame
      title={t('admin.enrol.codes_title')}
      lead={t('admin.enrol.codes_body')}
      step="codes"
      before={<Stepper current="codes" />}
      data-testid="enrol.codes"
    >
      <RecoveryCodes codes={codes ?? []} />
      <label htmlFor={checkId} className="flex items-center gap-2 text-body-sm font-bold">
        <Checkbox
          id={checkId}
          checked={saved}
          data-testid="enrol.codes.saved"
          onChange={(event) => setSaved(event.target.checked)}
        />
        {t('admin.enrol.saved_check')}
      </label>
      <div className="flex flex-col gap-2">
        <Button
          disabled={!saved}
          data-testid="enrol.codes.finish"
          onClick={() => {
            setFreshRecoveryCodes(undefined);
            setFinished(true);
          }}
        >
          {t('admin.enrol.finish')}
        </Button>
        {saved ? null : <p className="text-body-sm text-fg-2">{t('admin.enrol.finish_why')}</p>}
      </div>
    </AuthFrame>
  );
}
