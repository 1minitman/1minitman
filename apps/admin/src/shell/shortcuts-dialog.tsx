import { Checkbox, Dialog } from '@1minitman/ui-web';
import { Fragment } from 'react';
import { t } from '../lib/i18n';
import { useSingleKeyShortcuts } from './preferences';
import { modKeyLabel } from './mod-key';
import { MOD_KEY, SHORTCUT_HELP } from './shortcut-list';

/** The list of keyboard shortcuts opened by "?" (admin spec A04), with the switch to turn the single-key ones off. */
export const ShortcutsDialog = ({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) => {
  const { enabled, setEnabled } = useSingleKeyShortcuts();
  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('admin.shortcuts.title')}
      closeLabel={t('admin.common.close')}
      data-testid="shell.shortcuts"
      className="max-w-2xl"
    >
      <table className="w-full border-collapse text-left text-body-sm">
        <thead className="sr-only">
          <tr>
            <th scope="col">{t('admin.shortcuts.action')}</th>
            <th scope="col">{t('admin.shortcuts.keys')}</th>
          </tr>
        </thead>
        <tbody>
          {SHORTCUT_HELP.map((row) => (
            <tr
              key={row.label}
              className={row.modifier || enabled ? 'border-b' : 'border-b text-fg-2'}
            >
              <th scope="row" className="py-2 pr-4 font-semibold">
                {t(row.label)}
              </th>
              <td className="py-2 text-right whitespace-nowrap">
                {row.keys.map((key, index) => (
                  <Fragment key={key}>
                    {index > 0 ? (
                      <span className="px-1 text-fg-2">
                        {row.modifier ? '+' : t('admin.shortcuts.then')}
                      </span>
                    ) : null}
                    <kbd className="rounded-sm border px-1.5 py-0.5 font-code text-caption">
                      {key === MOD_KEY ? modKeyLabel() : key}
                    </kbd>
                  </Fragment>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <label className="flex min-h-6 items-center gap-2 text-body-sm font-semibold">
        <Checkbox
          data-testid="shell.shortcuts.single-key"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
        />
        {t('admin.preferences.single_key')}
      </label>
      <p className="text-body-sm text-fg-2">
        {enabled ? t('admin.preferences.single_key_hint') : t('admin.shortcuts.off_note')}
      </p>
    </Dialog>
  );
};
