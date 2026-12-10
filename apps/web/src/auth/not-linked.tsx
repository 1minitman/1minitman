import { Button } from '@1minitman/ui-web';
import { t } from '../lib/i18n';
import type { Provider } from '../lib/oauth';
import { BackButton } from './back-button';
import { Frame } from './frame';
import type { Step } from './steps';

export const providerName = (provider: Provider) =>
  t(provider === 'google' ? 'auth.provider.google' : 'auth.provider.apple');

/**
 * S1·E Not linked, from the mobile board (GAP-MOD03-84). The answer names no address, the web has
 * no Settings and no sign-up, so the body is provisional web copy and "I'm new, join with …" is
 * left out (GAP-MOD03-86).
 */
export const NotLinked = ({ provider, go }: { provider: Provider; go: (step: Step) => void }) => {
  const name = providerName(provider);
  const signIn = () => go({ kind: 'signIn' });
  return (
    <Frame
      title={t('auth.notLinked.title', { provider: name })}
      lead={t('web.auth.notLinked.body')}
      step="notLinked"
      back={<BackButton onBack={signIn} />}
      data-testid="notLinked"
    >
      <section
        aria-labelledby="why-we-ask"
        className="flex flex-col gap-1 rounded-md bg-surface p-4"
      >
        <h2 id="why-we-ask" className="font-bold">
          {t('auth.notLinked.whyTitle')}
        </h2>
        <p className="text-body-sm text-fg-2">{t('auth.notLinked.whyBody', { provider: name })}</p>
      </section>
      <Button data-testid="notLinked.useEmail" onClick={signIn}>
        {t('auth.notLinked.useEmail')}
      </Button>
      <Button variant="secondary" data-testid="notLinked.tryAnother" onClick={signIn}>
        {t('auth.notLinked.tryAnother', { provider: name })}
      </Button>
    </Frame>
  );
};
