import { t } from '../lib/i18n';

/** The boards' back arrow (L2, L3): a button named "Back". */
export const BackButton = ({ onBack }: { onBack: () => void }) => (
  <button
    type="button"
    aria-label={t('auth.back')}
    data-testid="auth.back"
    onClick={onBack}
    className="-ml-2 flex size-12 items-center justify-center rounded-md hover:bg-surface"
  >
    <svg viewBox="0 0 24 24" aria-hidden className="size-6" fill="none" stroke="currentColor">
      <path
        d="M19 12H5M12 19l-7-7 7-7"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  </button>
);
