import { TextInput, type TextInputProps } from '@1minitman/ui-web';
import { useState } from 'react';
import { t } from '../lib/i18n';

/** A password box with a Show / Hide switch (admin spec A02).  */
export const PasswordInput = (props: Omit<TextInputProps, 'type' | 'trailing'>) => {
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
          aria-label={t(shown ? 'admin.auth.hide_password' : 'admin.auth.show_password')}
          onClick={() => setShown((value) => !value)}
          className="shrink-0 rounded-sm px-1 text-body-sm font-bold underline underline-offset-2"
        >
          {shown ? t('admin.auth.hide') : t('admin.auth.show')}
        </button>
      }
    />
  );
};
