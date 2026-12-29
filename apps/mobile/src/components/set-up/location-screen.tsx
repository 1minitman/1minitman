import { size } from '@1minitman/tokens';
import { Button, Text, TextField, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import { Pressable, View } from 'react-native';
import Svg, { Circle, Line } from 'react-native-svg';
import { ErrorText, errorMessage, SignUpFrame } from '@/components/sign-up/parts';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { askForLocation, currentPoint } from '@/lib/permissions/location';
import {
  completeOnboarding,
  saveLocation,
  searchCities,
  type CityOption,
  type LocationChoice,
} from '@/lib/sign-up/setup-calls';
import { useSetUpStore } from '@/stores/set-up';

/** Where the member lands once set-up is complete: My Specs, with the first-run coach (C8). */
export const AFTER_SET_UP_ROUTE = '/specs';
/** OB3, when the system will not ask again (P-1192): its Back and city button return here. */
export const LOCATION_DENIED_ROUTE = '/permissions/location?cause=denied';
/** How long C6 waits after the last keystroke before searching. */
export const CITY_SEARCH_DELAY_MS = 300;

/** The primer's picture (M-C6 board): you in a ~1 km area, another person 3 km away. */
const Distances = ({ label }: { label: string }) => {
  const t = useTranslate();
  const fg = useThemeColor('fg');
  const fg2 = useThemeColor('fg-2');
  const border = useThemeColor('border');
  const sunken = useThemeColor('sunken');
  const bg = useThemeColor('bg');
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={label}
      className="self-center"
      style={{ width: 300, height: 230 }}
      testID="location.illustration"
    >
      <Svg width={300} height={230} viewBox="0 0 300 230">
        <Circle
          cx={120}
          cy={125}
          r={100}
          fill="none"
          stroke={border}
          strokeWidth={1.5}
          strokeDasharray="4 6"
        />
        <Circle
          cx={120}
          cy={125}
          r={62}
          fill="none"
          stroke={border}
          strokeWidth={1.5}
          strokeDasharray="4 6"
        />
        <Circle cx={120} cy={125} r={30} fill={sunken} />
        <Circle cx={120} cy={125} r={10} fill={fg} />
        <Circle cx={226} cy={58} r={10} fill={bg} stroke={fg} strokeWidth={3} />
        <Line
          x1={136}
          y1={115}
          x2={212}
          y2={67}
          stroke={fg2}
          strokeWidth={1.5}
          strokeDasharray="3 5"
        />
      </Svg>
      <Text
        variant="caption"
        muted
        className="absolute text-center font-title"
        style={{ left: 82, top: 164, width: 76 }}
      >
        {t('auth.setUp.location.you')}
      </Text>
      <Text
        variant="caption"
        className="absolute text-center font-title"
        style={{ left: 196, top: 76, width: 60 }}
      >
        {t('auth.setUp.location.distance')}
      </Text>
    </View>
  );
};

/** The cities matching what the member typed, read once the typing pauses. */
const useCitySearch = (query: string) => {
  const [settled, setSettled] = useState(query);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(query), CITY_SEARCH_DELAY_MS);
    return () => clearTimeout(timer);
  }, [query]);
  const trimmed = settled.trim();
  return useQuery({
    queryKey: ['options', 'cities', trimmed],
    queryFn: () => searchCities(trimmed),
    enabled: trimmed.length > 0,
  });
};

/**
 * C6 · Location (M-C6 board, MOD-03-MOB-05), onboarding step 10, the last. The primer explains
 * the rounded distance; "Allow location" then asks the system (foreground only). Allowed: the
 * point (with whether it is precise) and the `location` consent are sent, onboarding is
 * completed, and My Specs opens with the coach. Denied, or "Enter my city instead": the city
 * search (plan §5), and "Use {city}" saves that city instead. A beta city that needs an invite
 * (`invite_required`) asks for the code, which goes again with the same choice; a wrong, used or
 * expired code is shown on the field. A waitlist city (`market_waitlist`) says so, with no link to
 * the website's waitlist yet (GAP-MOD03-114). Either can go back and pick another city (P-0946,
 * the behaviour half of GAP-MOD03-09; the board's visuals are still to come). P-1192 (TRX-966,
 * store S16): denied when the system will not ask again (`canAskAgain` false, so no prompt shows)
 * opens OB3 to turn it on in Settings, over the city search.
 */
export const LocationScreen = () => {
  const t = useTranslate();
  const router = useRouter();
  const tap = useHaptic('selection');
  const fg = useThemeColor('fg');
  const [mode, setMode] = useState<'primer' | 'city'>('primer');
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<CityOption | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  // A choice the API refused until it has an invite code, or for a city on the waitlist.
  const [held, setHeld] = useState<{
    choice: LocationChoice;
    reason: 'invite' | 'waitlist';
  } | null>(null);
  const [inviteCode, setInviteCode] = useState('');
  const [inviteError, setInviteError] = useState<string | null>(null);
  const cities = useCitySearch(query);

  // The place already saved (P-1011, M1): when `complete` fails after the location is saved, a
  // retry of the same place goes straight to `complete`. Sending the location again would send an
  // invite code the save already redeemed, which the API refuses, and the member would be stuck.
  const saved = useRef<string | null>(null);
  const placeOf = (choice: LocationChoice) => JSON.stringify({ ...choice, invite_code: undefined });

  const finish = async (choice: LocationChoice) => {
    if (saved.current !== placeOf(choice)) {
      await saveLocation(choice);
      saved.current = placeOf(choice);
    }
    await completeOnboarding();
    useSetUpStore.getState().clear();
    router.replace(AFTER_SET_UP_ROUTE);
  };

  const run = async (work: () => Promise<void>) => {
    setSaving(true);
    setFormError(null);
    try {
      await work();
    } catch (thrown) {
      setFormError(errorMessage(t, toAppError(thrown)));
    } finally {
      setSaving(false);
    }
  };

  /** Saves the choice; a refusal that needs the member's answer holds the choice for it. */
  const attempt = async (choice: LocationChoice) => {
    try {
      await finish(choice);
    } catch (thrown) {
      const error = toAppError(thrown);
      if (error.reason === 'invite_required') {
        setHeld({ choice, reason: 'invite' });
        return;
      }
      if (error.reason === 'market_waitlist') {
        setHeld({ choice, reason: 'waitlist' });
        return;
      }
      const field = error.fields.find((entry) => entry.path === 'invite_code');
      if (field && choice.invite_code !== undefined) {
        setInviteError(errorMessage(t, error));
        return;
      }
      throw thrown;
    }
  };

  const sendInvite = () =>
    run(async () => {
      if (!held || inviteCode.trim() === '') return;
      tap();
      setInviteError(null);
      await attempt({ ...held.choice, invite_code: inviteCode.trim() });
    });

  const pickAnother = () => {
    tap();
    setHeld(null);
    setInviteCode('');
    setInviteError(null);
    setFormError(null);
    setPicked(null);
    setMode('city');
  };

  const allow = () =>
    run(async () => {
      tap();
      const access = await askForLocation();
      if (access.state !== 'granted') {
        setMode('city');
        if (access.state === 'denied' && !access.canAskAgain) router.push(LOCATION_DENIED_ROUTE);
        return;
      }
      const point = await currentPoint();
      await attempt({ source: 'gps', ...point, precise_ok: access.precise });
    });

  const confirmCity = () =>
    run(async () => {
      if (!picked) return;
      tap();
      await attempt({ source: 'city', city_id: picked.id });
    });

  if (held) {
    const waitlist = held.reason === 'waitlist';
    return (
      <SignUpFrame
        step={10}
        overline={t('auth.setUp.overline.finish')}
        title={t(
          waitlist ? 'auth.setUp.location.waitlistTitle' : 'auth.setUp.location.inviteTitle',
        )}
        body={t(waitlist ? 'error.market_waitlist' : 'error.invite_required')}
        testID={waitlist ? 'location.waitlist' : 'location.invite'}
        footer={
          <>
            {formError ? <ErrorText testID="location.error">{formError}</ErrorText> : null}
            {waitlist ? null : (
              <Button
                label={t('auth.signUp.continue')}
                disabled={saving || inviteCode.trim() === ''}
                onPress={() => void sendInvite()}
                testID="location.invite.send"
              />
            )}
            <Button
              label={t('auth.setUp.location.pickAnother')}
              variant="ghost"
              disabled={saving}
              onPress={pickAnother}
              testID="location.pickAnother"
            />
          </>
        }
      >
        {waitlist ? null : (
          <TextField
            label={t('auth.setUp.location.inviteCode')}
            value={inviteCode}
            onChangeText={(next) => {
              setInviteCode(next);
              if (inviteError) setInviteError(null);
            }}
            autoCapitalize="characters"
            autoCorrect={false}
            maxLength={64}
            error={inviteError}
            testID="location.inviteCode"
          />
        )}
      </SignUpFrame>
    );
  }

  if (mode === 'primer') {
    return (
      <SignUpFrame
        step={10}
        overline={t('auth.setUp.overline.finish')}
        title={t('auth.setUp.location.title')}
        body={t('auth.setUp.location.body')}
        testID="location"
        footer={
          <>
            {formError ? <ErrorText testID="location.error">{formError}</ErrorText> : null}
            <Button
              label={t('auth.setUp.location.allow')}
              disabled={saving}
              onPress={() => void allow()}
              testID="location.allow"
            />
            <Button
              label={t('auth.setUp.location.useCity')}
              variant="ghost"
              disabled={saving}
              onPress={() => {
                setFormError(null);
                setMode('city');
              }}
              testID="location.useCity"
            />
          </>
        }
      >
        <Distances label={t('auth.setUp.location.illustration')} />
      </SignUpFrame>
    );
  }

  const results = cities.data ?? [];
  const searched = query.trim().length > 0 && cities.isSuccess;
  return (
    <SignUpFrame
      step={10}
      overline={t('auth.setUp.overline.finish')}
      title={t('auth.setUp.location.cityTitle')}
      body={t('auth.setUp.location.cityBody')}
      testID="location"
      footer={
        <>
          {formError ? <ErrorText testID="location.error">{formError}</ErrorText> : null}
          <Button
            label={
              picked
                ? fillMessage(t('auth.setUp.location.confirmCity'), { city: picked.name })
                : t('auth.setUp.location.pickCity')
            }
            disabled={!picked || saving}
            onPress={() => void confirmCity()}
            testID="location.confirmCity"
          />
          <Button
            label={t('auth.setUp.location.useLocation')}
            variant="ghost"
            disabled={saving}
            onPress={() => {
              setFormError(null);
              setMode('primer');
            }}
            testID="location.usePrimer"
          />
        </>
      }
    >
      <View className="gap-2">
        <TextField
          label={t('auth.setUp.location.cityLabel')}
          value={query}
          onChangeText={(next) => {
            setQuery(next);
            setPicked(null);
            if (formError) setFormError(null);
          }}
          autoComplete="address-line2"
          textContentType="addressCity"
          autoCorrect={false}
          returnKeyType="search"
          nativeID="city-search"
          testID="location.citySearch"
        />
        {results.length > 0 ? (
          <View
            accessibilityRole="radiogroup"
            className="overflow-hidden rounded-sm border border-border"
            testID="location.cities"
          >
            {results.map((city, index) => {
              const chosen = picked?.id === city.id;
              const region = [city.admin_area, city.country].filter(Boolean).join(', ');
              return (
                <Pressable
                  key={city.id}
                  accessibilityRole="radio"
                  accessibilityLabel={`${city.name}, ${region}`}
                  accessibilityState={{ checked: chosen }}
                  onPress={() => {
                    tap();
                    setPicked(city);
                  }}
                  className={`min-h-12 flex-row items-center justify-between px-4 py-2 ${
                    index > 0 ? 'border-t border-border' : ''
                  } ${chosen ? 'bg-surface' : 'bg-bg'}`}
                  testID={`location.city.${city.id}`}
                >
                  <View>
                    <Text variant="title">{city.name}</Text>
                    <Text variant="caption" muted>
                      {region}
                    </Text>
                  </View>
                  {chosen ? <Feather name="check" size={size.icon - 6} color={fg} /> : null}
                </Pressable>
              );
            })}
          </View>
        ) : null}
        {searched && results.length === 0 ? (
          <Text variant="body-sm" muted accessibilityLiveRegion="polite" testID="location.noCity">
            {fillMessage(t('auth.setUp.location.noCity'), { query: query.trim() })}
          </Text>
        ) : null}
        {cities.isError ? (
          <ErrorText testID="location.searchError">
            {errorMessage(t, toAppError(cities.error))}
          </ErrorText>
        ) : null}
      </View>
    </SignUpFrame>
  );
};
