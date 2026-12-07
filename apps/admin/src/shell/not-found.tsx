import { t } from '../lib/i18n';
import { PageHeader } from './page-header';

export const NotFound = () => (
  <PageHeader
    title={t('admin.common.page_not_found')}
    description={t('admin.common.page_not_found_body')}
    crumbs={[]}
  />
);
