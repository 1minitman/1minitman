import { Button, Select } from '@1minitman/ui-web';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { t } from '../lib/i18n';
import { filledMacro, type MacroLocale } from '../lib/reply-macros';
import { replyMacrosQuery } from './support-queries';

// "Insert macro" in the reply composer (P-0761, GAP-MOD14-62): the active support macros by name;
// the one picked goes into the reply in the member's locale with their nickname. Only the reply
// composer has it: a note is never written from a member-facing macro.

export function ReplyMacroPicker({
  member,
  disabled,
  onInsert,
}: {
  member: { member_nickname: string | null; member_locale: MacroLocale | null };
  disabled: boolean;
  onInsert: (text: string) => void;
}) {
  const query = useQuery(replyMacrosQuery);
  const [picked, setPicked] = useState('');
  const macros = query.data?.items ?? [];

  if (query.isError) {
    return (
      <p className="mb-2 text-body-sm text-fg-2" data-testid="support.macros_failed">
        {t('admin.support.macros_failed')}
      </p>
    );
  }
  if (!query.isSuccess || macros.length === 0) return null;

  const insert = () => {
    const macro = macros.find((item) => item.id === picked);
    if (!macro) return;
    onInsert(filledMacro(macro, member));
    setPicked('');
  };

  return (
    <div className="mb-2 flex flex-wrap items-end gap-2" data-testid="support.macro_picker">
      <label className="inline-flex items-center gap-2 text-body-sm font-bold">
        {t('admin.support.macro')}
        <Select
          value={picked}
          frameClassName="w-64"
          disabled={disabled}
          onChange={(event) => setPicked(event.target.value)}
          data-testid="support.macro"
        >
          <option value="">{t('admin.support.macro_choose')}</option>
          {macros.map((macro) => (
            <option key={macro.id} value={macro.id}>
              {macro.name}
            </option>
          ))}
        </Select>
      </label>
      <Button
        variant="secondary"
        size="compact"
        disabled={disabled || picked === ''}
        onClick={insert}
        data-testid="support.insert_macro"
      >
        {t('admin.support.insert_macro')}
      </Button>
    </div>
  );
}
