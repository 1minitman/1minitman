import { palette } from '@1minitman/tokens';
import { Button, LogoRing, Text, useReduceMotion } from '@1minitman/ui-native';
import { useRouter } from 'expo-router';
import { useRef, useState, type ComponentRef } from 'react';
import { Modal, View, type Text as NativeText } from 'react-native';
import {
  oauthCalls,
  type OAuthCalls,
  type Provider,
  type ProviderTokenSource,
} from '@/lib/auth/oauth';
import { providerTokens } from '@/lib/auth/provider-tokens';
import { session } from '@/lib/auth/session';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { errorText, useTranslate } from '@/lib/i18n';
import { useRetryWait } from '@/lib/use-wait';
import { usePreferencesStore } from '@/stores/preferences';
import { useSignInStore } from '@/stores/sign-in';
import { useSheetFocus } from '@/lib/a11y-focus';

/**
 * Google and Apple sign-in from L1 and S1·E (MOD-03-MOB-04; boards S1, S2, S1·E). While the
 * provider's sheet and the API work, S1 shows; Cancel closes it and any late answer is ignored.
 * The API's answer then decides: signed in (L4), a new device to confirm (L2), an account to link
 * first (S2), or no account (S1·E). A refusal comes back as a message for the screen to show.
 */
export const useProviderSignIn = ({
  tokens = providerTokens,
  calls = oauthCalls,
}: { tokens?: ProviderTokenSource; calls?: OAuthCalls } = {}) => {
  const t = useTranslate();
  const router = useRouter();
  const store = useSignInStore();
  const locale = usePreferencesStore((state) => state.locale);
  const [pending, setPending] = useState<Provider | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const attempt = useRef(0);
  // P-1012 (X1): a 429 holds the provider buttons until its wait is over.
  const wait = useRetryWait();

  const start = async (provider: Provider, intent: 'sign_in' | 'sign_up' = 'sign_in') => {
    if (wait.waiting) return;
    const mine = ++attempt.current;
    const current = () => attempt.current === mine;
    setFailure(null);
    setPending(provider);
    try {
      const token = await tokens(provider);
      if (!current() || !token) return;
      const result = await calls.signIn(provider, token, { intent, locale });
      if (!current()) return;
      if (result.kind === 'link_required') {
        store.linkProvider(provider, result);
        router.push('/link-provider');
      } else if (result.kind === 'not_linked') {
        store.providerNotLinked(provider);
        router.push('/provider-not-linked');
      } else if (result.kind === 'confirm_device') {
        store.confirmDevice({
          token: result.pendingToken,
          expiresAt: result.pendingExpiresAt,
          channels: result.channels,
        });
        router.push('/verify-device');
      } else {
        const begun = await session.begin(result.pair).then(
          () => true,
          () => false,
        );
        store.signedIn(result.newDevice);
        router.replace(begun ? '/signed-in' : '/');
      }
    } catch (thrown) {
      if (current()) {
        const error = toAppError(thrown);
        wait.holdFor(error);
        setFailure(errorText(t, error));
      }
    } finally {
      if (current()) setPending(null);
    }
  };

  const cancel = () => {
    attempt.current += 1;
    setPending(null);
  };

  return { pending, failure, start, cancel, waiting: wait.waiting };
};

/** The menu drawer's scrim opacity (D3), so every sheet dims alike. */
const SCRIM_OPACITY = 0.55;

/** S1: "Finishing with {provider}…" over the screen while the provider's sheet is open. */
export const ProviderSheet = ({
  provider,
  onCancel,
}: {
  provider: Provider | null;
  onCancel: () => void;
}) => {
  // P-1077 (1MM-STD-03 section 7.3): with reduced motion the sheet fades in, never slides.
  const reduceMotion = useReduceMotion();
  // P-1076: the sheet's heading takes the screen reader's focus when it opens.
  const [sheetTitleRef] = useSheetFocus<ComponentRef<typeof NativeText>, null>(provider !== null);
  const t = useTranslate();
  const name = provider ? t(`auth.provider.${provider}`) : '';
  return (
    <Modal
      visible={provider !== null}
      transparent
      animationType={reduceMotion ? 'fade' : 'slide'}
      onRequestClose={onCancel}
    >
      {/* The menu's scrim (ink at the same opacity): the sheet sits over a dimmed L1. */}
      <View className="flex-1 justify-end">
        <View
          className="absolute inset-0"
          style={{ backgroundColor: palette.ink, opacity: SCRIM_OPACITY }}
          accessibilityElementsHidden
        />
        <View
          accessibilityViewIsModal
          className="items-center gap-5 rounded-t-2xl bg-bg px-4 pb-9 pt-3"
          testID="providerSheet"
        >
          <View className="h-1 w-9 rounded-sm bg-border" accessibilityElementsHidden />
          <View className="mt-3">
            <LogoRing
              size={64}
              label={fillMessage(t('auth.providerSheet.title'), { provider: name })}
            />
          </View>
          <View className="gap-2">
            <Text
              ref={sheetTitleRef}
              variant="title"
              accessibilityRole="header"
              accessibilityLiveRegion="polite"
              className="text-center"
            >
              {fillMessage(t('auth.providerSheet.title'), { provider: name })}
            </Text>
            <Text muted className="text-center">
              {fillMessage(t('auth.providerSheet.body'), { provider: name })}
            </Text>
          </View>
          <View className="rounded bg-surface px-3 py-2">
            <Text variant="caption" muted>
              {fillMessage(t('auth.providerSheet.note'), { provider: name })}
            </Text>
          </View>
          <View className="w-full">
            <Button
              label={t('auth.providerSheet.cancel')}
              variant="secondary"
              testID="providerSheet.cancel"
              onPress={onCancel}
            />
          </View>
        </View>
      </View>
    </Modal>
  );
};
