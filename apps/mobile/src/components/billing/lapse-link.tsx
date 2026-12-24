import { Button } from '@1minitman/ui-native';
import { useQuery } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useTranslate } from '@/lib/i18n';
import { LAPSE_KEY, lapseCalls } from '@/lib/lapse';

/**
 * The way to BL6 from BL1, BL4 and BL5 (P-0934, TRX-709): shown only while a lapse is coming,
 * which is when `GET /v1/me/lapse-choices` answers (409 otherwise, and nothing shows). The read is
 * D17's (`LAPSE_KEY`), so every screen agrees and it is not asked twice.
 */
export const LapseLink = ({ testID }: { testID: string }) => {
  const t = useTranslate();
  const router = useRouter();
  const lapse = useQuery({ queryKey: LAPSE_KEY, queryFn: lapseCalls.view, retry: false });
  if (!lapse.data) return null;
  return (
    <Button
      label={t('billing.lapse.link')}
      variant="secondary"
      testID={testID}
      onPress={() => router.push('/billing/lapse')}
    />
  );
};
