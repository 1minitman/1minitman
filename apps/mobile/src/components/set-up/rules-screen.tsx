import { Button, Text, useThemeColor } from '@1minitman/ui-native';
import Feather from '@expo/vector-icons/Feather';
import { useRouter } from 'expo-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';
import { Pressable, View } from 'react-native';
import { ErrorText, errorMessage, SignUpFrame } from '@/components/sign-up/parts';
import { toAppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { useTranslate } from '@/lib/i18n';
import { routeForStep } from '@/lib/sign-up/calls';
import { loadRuleDocuments, recordRuleConsents } from '@/lib/sign-up/setup-calls';
import { setUpLinkFor, type SetUpLink } from '@/lib/sign-up/setup-links';
import { usePreferencesStore } from '@/stores/preferences';

type Rule = 'adult' | 'terms' | 'guidelines';
const RULES: readonly Rule[] = ['adult', 'terms', 'guidelines'];

/**
 * A legal page's name: a link to LG1–LG3 while its screen exists (link map, P-1111), else plain
 * words. Inside a checkbox row a screen reader does not reach it, so the row also offers each
 * document as an action (`RuleRow`'s `documents`).
 */
const LegalName = ({ link, label }: { link: SetUpLink; label: string }) => {
  const router = useRouter();
  const route = setUpLinkFor(link);
  if (!route) return <Text variant="title">{label}</Text>;
  return (
    <Text
      variant="title"
      accessibilityRole="link"
      className="underline"
      onPress={() => router.push(route)}
      testID={`rules.link.${link}`}
    >
      {label}
    </Text>
  );
};

const RuleRow = ({
  checked,
  onToggle,
  title,
  label,
  hint,
  testID,
  documents = [],
}: {
  checked: boolean;
  onToggle: () => void;
  title: ReactNode;
  label: string;
  hint: string;
  testID: string;
  /** The documents the row names, each a screen-reader action that opens it (P-1111). */
  documents?: readonly { link: SetUpLink; label: string }[];
}) => {
  const inverse = useThemeColor('bg');
  const router = useRouter();
  const opens = documents.flatMap((document) => {
    const route = setUpLinkFor(document.link);
    return route ? [{ name: document.link, label: document.label, route }] : [];
  });
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityHint={hint}
      accessibilityState={{ checked }}
      accessibilityActions={
        opens.length > 0 ? opens.map(({ name, label: text }) => ({ name, label: text })) : undefined
      }
      onAccessibilityAction={(event) => {
        const open = opens.find((item) => item.name === event.nativeEvent.actionName);
        if (open) router.push(open.route);
      }}
      onPress={onToggle}
      className={`flex-row items-start gap-3 rounded-sm p-4 ${
        checked ? 'border-2 border-fg' : 'border border-border-strong'
      }`}
      testID={testID}
    >
      {/* P-1447: the box has an id of its own, so a test taps the box, never the row's centre,
          which on the guidelines row is the link. */}
      <View
        className={`h-6 w-6 items-center justify-center rounded-sm ${
          checked ? 'bg-fg' : 'border-2 border-border-strong'
        }`}
        testID={`${testID}.box`}
      >
        {checked ? <Feather name="check" size={14} color={inverse} /> : null}
      </View>
      <View className="flex-1">
        {title}
        <Text variant="body-sm" muted>
          {hint}
        </Text>
      </View>
    </Pressable>
  );
};

/**
 * C5 · A few ground rules (M-C5 board, MOD-03-MOB-05), onboarding step 9, under "FINISH". Three
 * ticks: 18 or older; Terms of Service and Privacy Policy; Community Guidelines. "I agree,
 * continue" stays off until all three are ticked, with a live hint counting what is left. It
 * records the four consents against the documents' current versions (read first, in the
 * member's language) and goes to the step the API is then at (C6).
 */
export const RulesScreen = () => {
  const t = useTranslate();
  const router = useRouter();
  const tap = useHaptic('selection');
  const locale = usePreferencesStore((state) => state.locale);
  const [ticked, setTicked] = useState<Record<Rule, boolean>>({
    adult: false,
    terms: false,
    guidelines: false,
  });
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const queryClient = useQueryClient();
  // The documents' current versions, which the consents name (read once per language).
  const read = useQuery({
    queryKey: ['legal', 'C5', locale],
    queryFn: () => loadRuleDocuments(locale),
    retry: false,
  });
  const documents = read.data ?? null;
  const loadError = read.isError ? errorMessage(t, toAppError(read.error)) : null;

  const left = RULES.filter((rule) => !ticked[rule]).length;
  const toggle = (rule: Rule) => () => {
    tap();
    setTicked((current) => ({ ...current, [rule]: !current[rule] }));
    if (formError) setFormError(null);
  };

  const submit = async () => {
    if (left > 0 || !documents) return;
    tap();
    setSaving(true);
    setFormError(null);
    try {
      const next = await recordRuleConsents(documents);
      router.push(routeForStep(next));
    } catch (thrown) {
      const failure = toAppError(thrown);
      // 422 `version_not_current` (P-1011, M3): a document changed since it was read. The current
      // versions are read again and the ticks cleared, so the member agrees to what is in force
      // and the next send names those versions, never the stale ones again.
      if (failure.reason === 'version_not_current') {
        setTicked({ adult: false, terms: false, guidelines: false });
        void queryClient.invalidateQueries({ queryKey: ['legal', 'C5', locale] });
      }
      setFormError(errorMessage(t, failure));
    } finally {
      setSaving(false);
    }
  };

  const terms = t('auth.setUp.rules.terms');
  const privacy = t('auth.setUp.rules.privacy');
  const guidelines = t('auth.setUp.rules.guidelines');
  const termsLabel = `${t('auth.setUp.rules.termsBefore')}${terms}${t('auth.setUp.rules.and')}${privacy}`;
  const guidelinesLabel = `${t('auth.setUp.rules.guidelinesBefore')}${guidelines}`;

  return (
    <SignUpFrame
      step={9}
      overline={t('auth.setUp.overline.finish')}
      title={t('auth.setUp.rules.title')}
      body={t('auth.setUp.rules.body')}
      testID="rules"
      footer={
        <>
          {loadError ? (
            <View className="gap-2">
              <ErrorText testID="rules.loadError">{loadError}</ErrorText>
              <Button
                label={t('common.retry')}
                variant="secondary"
                onPress={() => void read.refetch()}
                testID="rules.retry"
              />
            </View>
          ) : null}
          {formError ? <ErrorText testID="rules.error">{formError}</ErrorText> : null}
          <Button
            label={t('auth.setUp.rules.continue')}
            disabled={left > 0 || !documents || saving}
            onPress={() => void submit()}
            testID="rules.continue"
          />
          {left > 0 ? (
            <Text
              variant="caption"
              muted
              accessibilityLiveRegion="polite"
              className="text-center"
              testID="rules.hint"
            >
              {left === RULES.length
                ? t('auth.setUp.rules.tickAll')
                : fillMessage(t('auth.setUp.rules.tickMore'), { count: left })}
            </Text>
          ) : null}
        </>
      }
    >
      <View className="gap-3">
        <RuleRow
          checked={ticked.adult}
          onToggle={toggle('adult')}
          title={<Text variant="title">{t('auth.setUp.rules.adult')}</Text>}
          label={t('auth.setUp.rules.adult')}
          hint={t('auth.setUp.rules.adultHint')}
          testID="rules.adult"
        />
        <RuleRow
          checked={ticked.terms}
          onToggle={toggle('terms')}
          title={
            <Text variant="title">
              {t('auth.setUp.rules.termsBefore')}
              <LegalName link="terms" label={terms} />
              {t('auth.setUp.rules.and')}
              <LegalName link="privacy" label={privacy} />
            </Text>
          }
          label={termsLabel}
          hint={t('auth.setUp.rules.termsHint')}
          documents={[
            { link: 'terms', label: terms },
            { link: 'privacy', label: privacy },
          ]}
          testID="rules.terms"
        />
        <RuleRow
          checked={ticked.guidelines}
          onToggle={toggle('guidelines')}
          title={
            <Text variant="title">
              {t('auth.setUp.rules.guidelinesBefore')}
              <LegalName link="guidelines" label={guidelines} />
            </Text>
          }
          label={guidelinesLabel}
          hint={t('auth.setUp.rules.guidelinesHint')}
          documents={[{ link: 'guidelines', label: guidelines }]}
          testID="rules.guidelines"
        />
      </View>
    </SignUpFrame>
  );
};
