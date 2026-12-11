import { Button } from '@1minitman/ui-web';
import { useEffect, useRef, useState } from 'react';
import { t } from '../lib/i18n';
import {
  APPLE_SCRIPT,
  appleAnswerOf,
  appleCancelled,
  GOOGLE_SCRIPT,
  loadScript,
  rawNonce,
  sha256Hex,
  type ClientIds,
  type Provider,
} from '../lib/oauth';

/** What a provider hands back for the API: its id token, the raw nonce, and Apple's name. */
export interface ProviderToken {
  provider: Provider;
  idToken: string;
  nonce: string;
  name?: { first?: string; last?: string } | undefined;
}

interface GoogleId {
  initialize: (options: {
    client_id: string;
    nonce: string;
    callback: (answer: { credential?: string }) => void;
    ux_mode: 'popup';
    auto_select: false;
    context: 'signin';
  }) => void;
  renderButton: (parent: HTMLElement, options: Record<string, unknown>) => void;
}
interface AppleId {
  auth: {
    init: (options: {
      clientId: string;
      scope: string;
      redirectURI: string;
      nonce: string;
      usePopup: true;
    }) => void;
    signIn: () => Promise<unknown>;
  };
}
declare global {
  interface Window {
    google?: { accounts?: { id?: GoogleId } };
    AppleID?: AppleId;
  }
}

const newNonce = () => rawNonce((bytes) => crypto.getRandomValues(bytes));

/**
 * Google's own button (Google Identity Services gives an id token only through it, so it is not
 * the board's button: GAP-MOD03-86). Each sign-in uses a fresh nonce: after an answer the button
 * is set up again with a new one.
 */
const GoogleButton = ({
  clientId,
  busy,
  onToken,
  onUnavailable,
}: {
  clientId: string;
  busy: boolean;
  onToken: (token: ProviderToken) => void;
  onUnavailable: () => void;
}) => {
  const slot = useRef<HTMLDivElement>(null);
  const [round, setRound] = useState(0);
  // The latest handlers, read when Google answers, so a re-render does not set Google up again.
  const handlers = useRef({ onToken, onUnavailable });
  useEffect(() => {
    handlers.current = { onToken, onUnavailable };
  }, [onToken, onUnavailable]);
  useEffect(() => {
    let live = true;
    loadScript(GOOGLE_SCRIPT)
      .then(() => {
        const id = window.google?.accounts?.id;
        if (!live || !id || !slot.current) {
          if (live && !id) handlers.current.onUnavailable();
          return;
        }
        const nonce = newNonce();
        id.initialize({
          client_id: clientId,
          nonce,
          ux_mode: 'popup',
          auto_select: false,
          context: 'signin',
          callback: ({ credential }) => {
            if (!credential) return;
            setRound((value) => value + 1);
            handlers.current.onToken({ provider: 'google', idToken: credential, nonce });
          },
        });
        slot.current.replaceChildren();
        id.renderButton(slot.current, {
          type: 'standard',
          theme: 'outline',
          size: 'large',
          text: 'signin_with',
          shape: 'rectangular',
          logo_alignment: 'center',
          width: slot.current.clientWidth || 320,
        });
      })
      .catch(() => {
        if (live) handlers.current.onUnavailable();
      });
    return () => {
      live = false;
    };
    // `round` sets the button up again with a new nonce after each answer.
  }, [clientId, round]);
  return (
    <div
      ref={slot}
      data-testid="signIn.google"
      aria-busy={busy}
      className={`min-h-12 w-full ${busy ? 'pointer-events-none opacity-60' : ''}`}
    />
  );
};

/** The board's Apple button: Apple's script in a popup, with the nonce's hash (GAP-MOD03-27). */
const AppleButton = ({
  clientId,
  busy,
  onToken,
  onUnavailable,
}: {
  clientId: string;
  busy: boolean;
  onToken: (token: ProviderToken) => void;
  onUnavailable: () => void;
}) => {
  const [opening, setOpening] = useState(false);
  const signIn = async () => {
    setOpening(true);
    try {
      await loadScript(APPLE_SCRIPT);
      const apple = window.AppleID;
      if (!apple) {
        onUnavailable();
        return;
      }
      const nonce = newNonce();
      apple.auth.init({
        clientId,
        scope: 'name email',
        // The web app's own address, registered with Apple by the owner (GAP-MOD03-86).
        redirectURI: window.location.origin,
        nonce: await sha256Hex(nonce, crypto.subtle),
        usePopup: true,
      });
      const answer = appleAnswerOf(await apple.auth.signIn());
      if (answer) onToken({ provider: 'apple', idToken: answer.idToken, nonce, name: answer.name });
    } catch (error) {
      if (!appleCancelled(error)) onUnavailable();
    } finally {
      setOpening(false);
    }
  };
  return (
    <Button
      variant="secondary"
      loading={opening || busy}
      data-testid="signIn.apple"
      onClick={() => void signIn()}
    >
      {t('auth.signIn.apple')}
    </Button>
  );
};

/**
 * L1's "Or sign in with" row: a button for each provider whose client id the config gives
 * (TRX-171). With neither, the row is not shown at all.
 */
export const ProviderButtons = ({
  ids,
  busy,
  onToken,
  onUnavailable,
}: {
  ids: ClientIds;
  busy: boolean;
  onToken: (token: ProviderToken) => void;
  onUnavailable: () => void;
}) => {
  if (!ids.google && !ids.apple) return null;
  return (
    <section aria-labelledby="providers-heading" className="flex flex-col gap-3">
      <h2
        id="providers-heading"
        className="text-center text-[12px] leading-4 font-bold tracking-[0.06em] text-fg-3"
      >
        {t('auth.signIn.orWith')}
      </h2>
      {ids.google ? (
        <GoogleButton
          clientId={ids.google}
          busy={busy}
          onToken={onToken}
          onUnavailable={onUnavailable}
        />
      ) : null}
      {ids.apple ? (
        <AppleButton
          clientId={ids.apple}
          busy={busy}
          onToken={onToken}
          onUnavailable={onUnavailable}
        />
      ) : null}
      <p className="text-body-sm text-fg-2">{t('auth.signIn.providersNote')}</p>
    </section>
  );
};
