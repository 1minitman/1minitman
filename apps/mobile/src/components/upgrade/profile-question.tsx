import type { MessageKey } from '@1minitman/i18n';
import { Skeleton, Text } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { Pressable, View } from 'react-native';
import type { ProfileSet } from '@/lib/enrich';
import { filterCalls, setOptionsKey } from '@/lib/filters';
import { messageOr, useTranslate } from '@/lib/i18n';

/**
 * One P1 question (P-0924): the set's question over its options, "prefer not to say" included
 * (rule 5), as radios for a single-select set or up to `max_select` checks otherwise. The options
 * are `GET /v1/options/option-set.<key>`, shared with P3's sections.
 */
export const ProfileQuestion = ({
  set,
  chosen,
  onOption,
}: {
  set: ProfileSet;
  chosen: readonly string[];
  /** The option tapped, with the set's "prefer not to say" keys. */
  onOption: (option: string, preferNotToSay: ReadonlySet<string>) => void;
}) => {
  const t = useTranslate();
  const options = useQuery({
    queryKey: setOptionsKey(set.key),
    queryFn: () => filterCalls.setOptions(set.key),
  });
  const title = messageOr(t, (set.question_key ?? set.label_key) as MessageKey, 'p1.question');
  const quiet = new Set(
    (options.data ?? []).filter((option) => option.is_prefer_not_to_say).map((o) => o.key),
  );
  const real = chosen.filter((key) => !quiet.has(key)).length;
  const full = set.multi_select && set.max_select !== null && real >= set.max_select;

  return (
    <View className="gap-2" testID={`p1.set.${set.key}`}>
      <Text variant="label" muted accessibilityRole="header">
        {title}
      </Text>
      {options.data ? (
        <View
          accessibilityRole={set.multi_select ? undefined : 'radiogroup'}
          accessibilityLabel={title}
          className="flex-row flex-wrap gap-2"
        >
          {options.data.map((option) => {
            const on = chosen.includes(option.key);
            const disabled = !on && full && !option.is_prefer_not_to_say;
            return (
              <Pressable
                key={option.key}
                accessibilityRole={set.multi_select ? 'checkbox' : 'radio'}
                accessibilityState={{ checked: on, disabled }}
                disabled={disabled}
                onPress={() => onOption(option.key, quiet)}
                className={`min-h-11 justify-center rounded px-3 ${on ? 'bg-inverse-bg' : 'border border-border-strong'}`}
                testID={`p1.option.${set.key}.${option.key}`}
              >
                <Text className={on ? 'text-inverse-fg' : 'text-fg'}>
                  {messageOr(t, option.label_key as MessageKey, 'p1.option')}
                </Text>
              </Pressable>
            );
          })}
        </View>
      ) : options.error ? (
        <Text variant="caption" muted testID={`p1.set.${set.key}.error`}>
          {t('p3.section.error')}
        </Text>
      ) : (
        <Skeleton className="h-11 w-full rounded" />
      )}
    </View>
  );
};
