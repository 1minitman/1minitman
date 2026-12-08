import { Button, CopyButton } from '@1minitman/ui-web';
import { Download } from 'lucide-react';
import { t } from '../lib/i18n';

/** Saves the codes as a text file made in the browser; nothing is sent anywhere. */
const download = (codes: string[]) => {
  const body = `${t('admin.enrol.codes_file_title')}\n\n${codes.join('\n')}\n`;
  const url = URL.createObjectURL(new Blob([body], { type: 'text/plain' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = '1minitman-admin-recovery-codes.txt';
  link.click();
  URL.revokeObjectURL(url);
};

/** The ten recovery codes, shown once (rule 15), with Copy and Download. */
export const RecoveryCodes = ({ codes }: { codes: string[] }) => (
  <div className="flex flex-col gap-3">
    <ul
      aria-label={t('admin.enrol.codes_list')}
      data-testid="recovery.codes"
      className="grid grid-cols-2 gap-x-4 gap-y-2 rounded-sm border p-4 font-code text-body-sm"
    >
      {codes.map((code) => (
        <li key={code}>{code}</li>
      ))}
    </ul>
    <div className="flex flex-wrap items-center gap-3">
      <span className="inline-flex items-center gap-1 text-body-sm font-bold">
        <CopyButton
          value={codes.join('\n')}
          label={t('admin.enrol.copy_codes')}
          copiedLabel={t('admin.common.copied')}
          data-testid="recovery.copy"
        />
        <span aria-hidden>{t('admin.enrol.copy_codes')}</span>
      </span>
      <Button
        variant="secondary"
        size="compact"
        data-testid="recovery.download"
        onClick={() => download(codes)}
      >
        <Download aria-hidden focusable={false} className="size-4" />
        {t('admin.enrol.download_codes')}
      </Button>
    </div>
  </div>
);
