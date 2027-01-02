import type { MessageKey } from '@1minitman/i18n';
import { Button, Text } from '@1minitman/ui-native';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { View } from 'react-native';
import { AppealForm, APPEAL_END_KEY, type AppealEnd } from '@/components/standing/appeal-form';
import { fillMessage } from '@/lib/format';
import { useTranslate } from '@/lib/i18n';
import { endDateOf, STANDING_KEY, standingCalls, type Appeal, type Warning } from '@/lib/standing';

type Translate = ReturnType<typeof useTranslate>;

/**
 * A warning's words: its warning-specific key when the API sends one this build knows
 * (`member_warning_key`, P-1483, GAP-MOD09-103), else the general warning line. Never the reason's
 * shared `message_key`, which speaks of restrictions ("Your account is limited…") and reads wrong
 * on a warning (coordinator, 2 Jan 2027). The field is read when the contract carries it, so the
 * switch needs no change here.
 */
const messageOf = (t: Translate, warning: Warning) => {
  const key = (warning as Warning & { member_warning_key?: string | null }).member_warning_key;
  return (
    (key ? (t(key as MessageKey) as string | undefined) : undefined) ?? t('as1.warning.general')
  );
};

/**
 * AS1's warnings (P-1437, GAP-MOD09-03; MOD-09 plan, OD-35): each warning not reversed and still
 * inside the appeal window, newest first (`warnings` in `GET /v1/me/account-status`), with its
 * words (`messageOf`) and date, then its appeal: the appeal's status once there is one, "Appeal this decision"
 * (once, 1–1500 characters, `POST /v1/appeals` with its `moderation_action_id`) while it can be
 * appealed, or that the time has passed. Copy: placeholders (GAP-MOD09-102).
 */
export const WarningList = ({
  warnings,
  locale,
  replyHours,
  online,
  openedAt,
}: {
  warnings: readonly Warning[];
  locale: string;
  replyHours: number;
  online: boolean;
  openedAt: number;
}) => {
  const t = useTranslate();
  if (warnings.length === 0) return null;
  return (
    <View className="gap-3" testID="as1.warnings">
      <Text variant="title">{t('as1.warnings.title')}</Text>
      {warnings.map((warning) => (
        <WarningRow
          key={warning.id}
          warning={warning}
          t={t}
          locale={locale}
          replyHours={replyHours}
          online={online}
          openedAt={openedAt}
        />
      ))}
    </View>
  );
};

const WarningRow = ({
  warning,
  t,
  locale,
  replyHours,
  online,
  openedAt,
}: {
  warning: Warning;
  t: Translate;
  locale: string;
  replyHours: number;
  online: boolean;
  openedAt: number;
}) => {
  const queryClient = useQueryClient();
  const [writing, setWriting] = useState(false);
  const [sent, setSent] = useState<Appeal | null>(null);
  const [ended, setEnded] = useState<AppealEnd | null>(null);
  const appeal = sent ?? warning.appeal;
  const open = warning.can_appeal && Date.parse(warning.appeal_until) > openedAt;
  const id = warning.id;

  return (
    <View className="gap-2 rounded border border-border p-3.5" testID={`as1.warning.${id}`}>
      <Text>{messageOf(t, warning)}</Text>
      <Text variant="caption" muted>
        {fillMessage(t('as1.warning.on'), { date: endDateOf(warning.created_at, locale) })}
      </Text>
      {appeal ? (
        <Text testID={`as1.warning.appealed.${id}`}>
          {fillMessage(t(`h6.appeal.status.${appeal.status}` as MessageKey), {
            ref: appeal.public_ref,
            hours: replyHours,
          })}
        </Text>
      ) : ended ? (
        <Text muted testID={`as1.warning.ended.${id}`}>
          {t(APPEAL_END_KEY[ended])}
        </Text>
      ) : !open ? (
        <Text muted testID={`as1.warning.closed.${id}`}>
          {t('as1.warning.closed')}
        </Text>
      ) : writing ? (
        <AppealForm
          title={t('as1.warning.appealTitle')}
          sendLabel={t('as1.warning.send')}
          disabled={!online}
          send={(text, key) => standingCalls.appealWarning(id, text, key)}
          onSent={(made) => {
            setSent(made);
            void queryClient.invalidateQueries({ queryKey: STANDING_KEY });
          }}
          onEnded={(end) => {
            setEnded(end);
            void queryClient.invalidateQueries({ queryKey: STANDING_KEY });
          }}
          onCancel={() => setWriting(false)}
          testID={`as1.warning.form.${id}`}
        />
      ) : (
        <Button
          label={t('as1.warning.appeal')}
          variant="secondary"
          disabled={!online}
          onPress={() => setWriting(true)}
          testID={`as1.warning.appeal.${id}`}
        />
      )}
    </View>
  );
};
