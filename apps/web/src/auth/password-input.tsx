import { TextInput, type TextInputProps } from '@1minitman/ui-web';
import { useState } from 'react';
import { t } from '../lib/i18n';

/** L1's password box with its Show / Hide switch. */
export const PasswordInput = ({
  toggleTestId = 'signIn.password.toggle',
  ...props
}: Omit<TextInputProps, 'type' | 'trailing'> & { toggleTestId?: string }) => {
  const [shown, setShown] = useState(false);
  return (
    <TextInput
      {...props}
      type={shown ? 'text' : 'password'}
      spellCheck={false}
      autoCapitalize="none"
      trailing={
        <button
          type="button"
          // The name says what a press does, so it always contains the visible word.
          aria-label={t(shown ? 'auth.signIn.hidePassword' : 'auth.signIn.showPassword')}
          data-testid={toggleTestId}
          onClick={() => setShown((value) => !value)}
          className="shrink-0 rounded-sm px-1 text-body-sm font-bold underline underline-offset-2"
        >
          {shown ? t('auth.signIn.hide') : t('auth.signIn.show')}
        </button>
      }
    />
  );
};
