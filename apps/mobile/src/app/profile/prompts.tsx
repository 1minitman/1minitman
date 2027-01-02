import type { MessageKey } from '@1minitman/i18n';
import { Button, Skeleton, Text, TextField } from '@1minitman/ui-native';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'expo-router';
import { useCallback, useRef, useState, type ComponentRef } from 'react';
import { Pressable, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { AuthHeader } from '@/components/auth/auth-header';
import { ErrorText } from '@/components/feedback';
import { SavedVoicePlayer } from '@/components/profile/saved-voice';
import { VoiceAnswer } from '@/components/profile/voice-answer';
import { UndoToast } from '@/components/undo-toast';
import { useConfig } from '@/lib/config';
import { toAppError, type AppError } from '@/lib/errors';
import { fillMessage } from '@/lib/format';
import { useHaptic } from '@/lib/haptics';
import { errorText, fieldErrorText, messageOr, useTranslate } from '@/lib/i18n';
import { useIsOnline } from '@/lib/network';
import {
  MY_PROMPTS_KEY,
  PROMPT_POSITIONS,
  PROMPT_TEXT_MAX,
  promptCalls,
  PROMPTS_KEY,
  promptsFor,
  textLength,
  type PromptAnswer,
  type PromptPosition,
  voiceCapMs,
} from '@/lib/prompts';
import { ME_KEY } from '@/lib/settings';
import { z } from 'zod';
import { KeyboardSafe } from '@/components/keyboard-safe';
import { KeyboardScrollView } from '@/components/keyboard-scroll-view';

type Editing = {
  position: PromptPosition;
  promptId: number | null;
  text: string;
  mode: 'text' | 'voice';
};
type Removed = { position: PromptPosition; until: string };

/**
 * PM8 Prompts (MOD-04-MOB-03, P-0799, TRX-574; plan §3.2 and §7), from PM1's prompts row. Three
 * slots: an answered one shows its prompt and answer (and "being checked" while moderation is
 * pending, or that review removed it), with Edit and Remove; an empty one picks a prompt from the
 * catalogue (text answers allowed, not already used) and takes a text answer of 1–150 characters.
 * Remove goes at once with Undo until the API's `undo_until`. Online only: offline, the answers
 * stay readable and the buttons are off. A voice answer (P-0800) is recorded here when the prompt
 * allows one: see `VoiceAnswer`.
 * Preview on D4 waits (GAP-MOD04-01).
 */
export default function Prompts() {
  const t = useTranslate();
  const router = useRouter();
  const queryClient = useQueryClient();
  const online = useIsOnline() !== false;
  const select = useHaptic('selection');
  const catalogue = useQuery({ queryKey: PROMPTS_KEY, queryFn: promptCalls.catalogue });
  const mine = useQuery({ queryKey: MY_PROMPTS_KEY, queryFn: promptCalls.mine });
  const [editing, setEditing] = useState<Editing | null>(null);
  const [removed, setRemoved] = useState<Removed | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // P-1012 (X2): the refusal itself, so a 422 on the answer shows on its field.
  const [refused, setRefused] = useState<AppError | null>(null);
  const sending = useRef(false);
  // P-1447: the editor's Save row comes above the keyboard with the answer field.
  const actions = useRef<ComponentRef<typeof View>>(null);
  // The server's own limit for voice prompts (intro.voice_max_seconds), at most 20 s (P-0800).
  const capMs = voiceCapMs(useConfig('intro.voice_max_seconds', z.number(), 20));
  const voiceOffered = (catalogue.data ?? []).some((prompt) => prompt.allows_voice);

  const answers = mine.data?.items ?? [];
  const answerAt = (position: PromptPosition) =>
    answers.find((answer) => answer.position === position) ?? null;
  const promptText = (promptId: number) => {
    const prompt = catalogue.data?.find((item) => item.id === promptId);
    return prompt ? messageOr(t, prompt.text_key as MessageKey, 'pm8.prompt') : t('pm8.prompt');
  };

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: MY_PROMPTS_KEY }),
      queryClient.invalidateQueries({ queryKey: ME_KEY }),
    ]);

  const act = async (work: () => Promise<void>) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setError(null);
    setRefused(null);
    try {
      await work();
    } catch (thrown) {
      const failure = toAppError(thrown);
      setRefused(failure);
      setError(errorText(t, failure));
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const save = () =>
    act(async () => {
      if (!editing?.promptId) return;
      await promptCalls.answerText(editing.position, editing.promptId, editing.text);
      setEditing(null);
      await refresh();
    });

  const remove = (position: PromptPosition) =>
    act(async () => {
      const { undo_until } = await promptCalls.remove(position);
      setRemoved({ position, until: undo_until });
      await refresh();
    });

  const undo = () =>
    act(async () => {
      if (!removed) return;
      select();
      await promptCalls.restore(removed.position);
      setRemoved(null);
      await refresh();
    });

  const expire = useCallback(() => setRemoved(null), []);
  const tooLong = editing ? textLength(editing.text) > PROMPT_TEXT_MAX : false;
  const empty = editing ? textLength(editing.text) === 0 : true;

  const answered = (answer: PromptAnswer) => (
    <View className="gap-1">
      <Text variant="title">{promptText(answer.prompt_id)}</Text>
      {answer.kind === 'text' ? (
        <Text testID={`pm8.answer.${answer.position}`}>{answer.text}</Text>
      ) : (
        <Text muted testID={`pm8.answer.${answer.position}`}>
          {fillMessage(t('pm8.voice'), {
            seconds: Math.round((answer.voice_duration_ms ?? 0) / 1000),
          })}
        </Text>
      )}
      {answer.moderation_status === 'pending' ? (
        <Text variant="caption" muted testID={`pm8.pending.${answer.position}`}>
          {t('pm8.pending')}
        </Text>
      ) : answer.moderation_status === 'rejected' ? (
        <Text variant="caption" muted testID={`pm8.rejected.${answer.position}`}>
          {t('pm8.rejected')}
        </Text>
      ) : null}
      <View className="flex-row gap-2">
        {/* P-1190 (GAP-MOD04-52): the saved voice answer can be played back. */}
        {answer.kind === 'voice' && answer.voice_url ? (
          <SavedVoicePlayer
            url={answer.voice_url}
            words={promptText(answer.prompt_id)}
            testID={`pm8.play.${answer.position}`}
          />
        ) : null}
        {answer.kind === 'text' ? (
          <Button
            label={t('pm8.edit')}
            variant="secondary"
            onPress={() =>
              setEditing({
                position: answer.position as PromptPosition,
                promptId: answer.prompt_id,
                text: answer.text ?? '',
                mode: 'text',
              })
            }
            disabled={busy || !online}
            testID={`pm8.edit.${answer.position}`}
          />
        ) : null}
        <Button
          label={t('pm8.remove')}
          variant="ghost"
          onPress={() => void remove(answer.position as PromptPosition)}
          disabled={busy || !online}
          testID={`pm8.remove.${answer.position}`}
        />
      </View>
    </View>
  );

  const editor = (state: Editing) => (
    <View className="gap-3" testID="pm8.editor">
      {voiceOffered ? (
        <View accessibilityRole="radiogroup" className="flex-row gap-2">
          {(['text', 'voice'] as const).map((mode) => {
            const on = state.mode === mode;
            return (
              <Pressable
                key={mode}
                accessibilityRole="radio"
                accessibilityState={{ checked: on }}
                onPress={() => setEditing({ ...state, mode, promptId: null })}
                className={`min-h-11 justify-center rounded px-3 ${on ? 'bg-inverse-bg' : 'border border-border-strong'}`}
                testID={`pm8.mode.${mode}`}
              >
                <Text className={on ? 'text-inverse-fg' : 'text-fg'}>{t(`pm8.mode.${mode}`)}</Text>
              </Pressable>
            );
          })}
        </View>
      ) : null}
      <Text variant="label" muted>
        {t('pm8.pick')}
      </Text>
      <View accessibilityRole="radiogroup" className="gap-1">
        {promptsFor(catalogue.data ?? [], answers, state.position, state.mode).map((prompt) => {
          const on = prompt.id === state.promptId;
          return (
            <Pressable
              key={prompt.id}
              accessibilityRole="radio"
              accessibilityState={{ checked: on }}
              onPress={() => {
                select();
                setEditing({ ...state, promptId: prompt.id });
              }}
              className={`min-h-11 justify-center rounded px-3 ${on ? 'bg-inverse-bg' : 'border border-border-strong'}`}
              testID={`pm8.prompt.${prompt.key}`}
            >
              <Text className={on ? 'text-inverse-fg' : 'text-fg'}>
                {messageOr(t, prompt.text_key as MessageKey, 'pm8.prompt')}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {state.mode === 'voice' ? (
        state.promptId ? (
          <VoiceAnswer
            position={state.position}
            promptId={state.promptId}
            capMs={capMs}
            online={online}
            onSaved={() => {
              setEditing(null);
              void refresh();
            }}
          />
        ) : null
      ) : (
        <TextField
          label={t('pm8.answer')}
          value={state.text}
          onChangeText={(text) => {
            setEditing({ ...state, text });
            setRefused(null);
          }}
          multiline
          hint={fillMessage(t('pm8.count'), {
            count: textLength(state.text),
            max: PROMPT_TEXT_MAX,
          })}
          error={
            tooLong
              ? fillMessage(t('error.field.too_long'), {
                  label: t('pm8.answer'),
                  max: PROMPT_TEXT_MAX,
                })
              : fieldErrorText(t, refused, 'text', t('pm8.answer'))
          }
          testID="pm8.text"
        />
      )}
      <View ref={actions} className="flex-row gap-2">
        {state.mode === 'text' ? (
          <Button
            label={t('pm8.save')}
            onPress={() => void save()}
            disabled={busy || !online || !state.promptId || empty || tooLong}
            testID="pm8.save"
          />
        ) : null}
        <Button
          label={t('pm8.cancel')}
          variant="ghost"
          onPress={() => setEditing(null)}
          disabled={busy}
          testID="pm8.cancel"
        />
      </View>
    </View>
  );

  return (
    <SafeAreaView className="flex-1 bg-bg" testID="screen.PM8">
      <View className="px-4">
        <AuthHeader onBack={() => router.back()} title={t('pm8.title')} />
      </View>
      <KeyboardSafe>
        {/* P-1326 (TRX-1100): the answer field sits low; on iOS it stayed under the keyboard. */}
        <KeyboardScrollView contentContainerClassName="gap-5 px-4 pb-8" revealRef={actions}>
          {!online ? (
            <Text muted testID="pm8.offline">
              {t('pm8.offline')}
            </Text>
          ) : null}
          {mine.data && catalogue.data ? (
            PROMPT_POSITIONS.map((position) => {
              const answer = answerAt(position);
              return (
                <View
                  key={position}
                  className="gap-2 rounded border border-border p-3"
                  testID={`pm8.slot.${position}`}
                >
                  {editing?.position === position ? (
                    editor(editing)
                  ) : answer ? (
                    answered(answer)
                  ) : (
                    <Button
                      label={t('pm8.add')}
                      variant="secondary"
                      onPress={() =>
                        setEditing({ position, promptId: null, text: '', mode: 'text' })
                      }
                      disabled={busy || !online || editing !== null}
                      testID={`pm8.add.${position}`}
                    />
                  )}
                </View>
              );
            })
          ) : mine.error || catalogue.error ? (
            <View className="gap-2">
              <ErrorText testID="pm8.loadError">
                {errorText(t, toAppError(mine.error ?? catalogue.error))}
              </ErrorText>
              <Button
                label={t('common.retry')}
                variant="secondary"
                onPress={() => {
                  void mine.refetch();
                  void catalogue.refetch();
                }}
                testID="pm8.retry"
              />
            </View>
          ) : (
            <View className="gap-3" testID="pm8.loading">
              <Skeleton className="h-24 w-full rounded" />
              <Skeleton className="h-24 w-full rounded" />
            </View>
          )}
          {error ? <ErrorText testID="pm8.error">{error}</ErrorText> : null}
        </KeyboardScrollView>
      </KeyboardSafe>
      {removed ? (
        <View className="px-4 pb-2">
          <UndoToast
            message={t('pm8.removed')}
            undoLabel={t('pm8.undo')}
            until={removed.until}
            onUndo={() => void undo()}
            onExpire={expire}
            disabled={busy || !online}
            testID="pm8.toast"
          />
        </View>
      ) : null}
    </SafeAreaView>
  );
}
