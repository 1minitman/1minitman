import { Button, Text } from '@1minitman/ui-native';
import { View } from 'react-native';
import { useTranslate } from '@/lib/i18n';

/**
 * The microphone primer (P-1192, TRX-966, store S17), shown before the system prompt while the
 * member has never been asked (the recorder's `primer` phase). It says when the microphone is
 * used; Allow asks the system, and Not now goes back without asking. The same in PM8, D9 and MF2.
 * The words are placeholders (GAP-MOD08-70).
 */
export const MicrophonePrimer = ({
  onAllow,
  onNotNow,
  testID,
}: {
  onAllow: () => void;
  onNotNow: () => void;
  testID: string;
}) => {
  const t = useTranslate();
  return (
    <View className="gap-2" testID={testID}>
      <Text testID={`${testID}.body`}>{t('voice.primer.body')}</Text>
      <View className="flex-row flex-wrap gap-2">
        <Button label={t('voice.primer.allow')} testID={`${testID}.allow`} onPress={onAllow} />
        <Button
          label={t('voice.primer.notNow')}
          variant="ghost"
          testID={`${testID}.notNow`}
          onPress={onNotNow}
        />
      </View>
    </View>
  );
};
