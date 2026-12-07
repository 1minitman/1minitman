import { t } from '../lib/i18n';

export const NotFound = () => (
  <div className="max-w-xl">
    <h1 className="text-h1">{t('admin.common.page_not_found')}</h1>
    <p className="mt-2 text-fg-2">{t('admin.common.page_not_found_body')}</p>
  </div>
);
