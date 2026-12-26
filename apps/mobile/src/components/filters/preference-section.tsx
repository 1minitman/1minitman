import type { MessageKey } from '@1minitman/i18n';
import { Skeleton, Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { Pressable, Switch, View } from 'react-native';
import { filterCalls, setOptionsKey, type PreferenceSet } from '@/lib/filters';
import { messageOr, useTranslate } from '@/lib/i18n';

/**
 * One P3 section (P-0780): "open to" over the set's options (a radio for a single-select set, up
 * to `max_select` checks otherwise; "prefer not to say" is not a preference, so not offered), and,
 * where the set allows, the deal-breaker switch. Deal-breakers are Premium
 * (`profile.premium_sections`): locked without it, with no price (GAP-MOD07-37); with it, the
 * switch needs an option chosen first.
 */
export const PreferenceSection = ({
  set,
  chosen,
  dealbreaker,
  premium,
  onOption,
  onDealbreaker,
}: {
  set: PreferenceSet;
  chosen: readonly string[];
  dealbreaker: boolean;
  premium: boolean;
  onOption: (optionKey: string) => void;
  onDealbreaker: () => void;
}) => {
  const t = useTranslate();
  const options = useQuery({
    queryKey: setOptionsKey(set.key),
    queryFn: () => filterCalls.setOptions(set.key),
  });
  const title = messageOr(t, set.label_key as MessageKey, 'p3.section');
  const offered = (options.data ?? []).filter((option) => !option.is_prefer_not_to_say);
  const full = set.multi_select && set.max_select !== null && chosen.length >= set.max_select;

  return (
    <View className="gap-2" testID={`p3.set.${set.key}`}>
      <Text variant="label" muted accessibilityRole="header">
        {title}
      </Text>
      {options.data ? (
        <View
          accessibilityRole={set.multi_select ? undefined : 'radiogroup'}
          accessibilityLabel={title}
          className="flex-row flex-wrap gap-2"
        >
          {offered.map((option) => {
            const on = chosen.includes(option.key);
            const disabled = !on && full;
            return (
              <Pressable
                key={option.key}
                accessibilityRole={set.multi_select ? 'checkbox' : 'radio'}
                accessibilityState={{ checked: on, disabled }}
                disabled={disabled}
                onPress={() => onOption(option.key)}
                className={`min-h-11 justify-center rounded px-3 ${on ? 'bg-inverse-bg' : 'border border-border-strong'}`}
                testID={`p3.option.${set.key}.${option.key}`}
              >
                <Text className={on ? 'text-inverse-fg' : 'text-fg'}>
                  {messageOr(t, option.label_key as MessageKey, 'p3.option')}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : options.error ? (
        <Text variant="caption" muted testID={`p3.set.${set.key}.error`}>
          {t('p3.section.error')}
        </Text>
      ) : (
        <Skeleton className="h-11 w-full rounded" />
      )}
      {set.can_be_dealbreaker ? (
        <View className="min-h-touch flex-row items-center gap-3">
          <View className="flex-1">
            <Text>{t('p3.dealbreaker')}</Text>
            <Text variant="caption" muted testID={`p3.dealbreaker.${set.key}.note`}>
              {premium ? t('p3.dealbreaker.hint') : t('p3.dealbreaker.locked')}
            </Text>
          </View>
          <Switch
            accessibilityLabel={`${t('p3.dealbreaker')}: ${title}`}
            value={premium && dealbreaker}
            onValueChange={onDealbreaker}
            disabled={!premium || (chosen.length === 0 && !dealbreaker)}
            testID={`p3.dealbreaker.${set.key}`}
          />
        </View>
      ) : null}
    </View>
  );
};
