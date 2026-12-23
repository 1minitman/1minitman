import { Button, useToast } from '@1minitman/ui-web';
import { useState } from 'react';
import { t } from '../lib/i18n';
import { problemMessage, problemOf } from '../lib/problem';
import { invoicePdfLink } from './billing-queries';

// An invoice's PDF (A19, P-0888): a short-lived signed link asked for on the click and opened in a
// new tab; never cached or shown as text. An invoice not rendered yet says so (A19's state).

export function InvoicePdfButton({ id, rendered }: { id: string; rendered: boolean }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (!rendered) {
    return (
      <span className="text-caption text-fg-2" data-testid="billing.pdf_pending">
        {t('admin.billing.pdf_pending')}
      </span>
    );
  }
  return (
    <Button
      variant="secondary"
      size="compact"
      loading={busy}
      data-testid="billing.pdf"
      onClick={() => {
        setBusy(true);
        invoicePdfLink(id)
          .then((link) => {
            window.open(link.url, '_blank', 'noopener');
          })
          .catch((error: unknown) => {
            toast.show({ tone: 'error', message: problemMessage(problemOf(error)) });
          })
          .finally(() => setBusy(false));
      }}
    >
      {t('admin.billing.pdf')}
    </Button>
  );
}
