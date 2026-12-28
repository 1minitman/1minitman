import { QueryClient, QueryClientProvider, onlineManager } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import LegalDocument from '@/app/legal/[kind]';
import { unsignedApi } from '@/lib/auth/session';
import { AppError, clientError } from '@/lib/errors';
import { LEGAL_SAVED_KEY, legalRoute, readLegalDocument, savedLegalDocument } from '@/lib/legal';
import { useNetworkStore } from '@/lib/network';
import { kv } from '@/lib/storage/kv';
import { usePreferencesStore } from '@/stores/preferences';

// LG1–LG3, read-only (P-1111, TRX-885): the published document from `GET /v1/legal/{kind}` on the
// unsigned client, with loading, error with Retry, and offline states.
const mockRouter = { push: jest.fn(), back: jest.fn(), replace: jest.fn() };
let mockKind: string | undefined = 'privacy';
jest.mock('expo-router', () => ({
  useRouter: () => mockRouter,
  useLocalSearchParams: () => ({ kind: mockKind }),
}));
jest.mock('@/lib/sentry', () => ({ reportError: jest.fn() }));
jest.mock('@/lib/auth/session', () => ({ unsignedApi: { GET: jest.fn() } }));
const get = jest.mocked(unsignedApi.GET);

const DOCUMENT = {
  id: '0190a000-0000-7000-8000-000000000002',
  kind: 'privacy' as const,
  locale: 'en' as const,
  version: '2.1',
  title: 'Privacy Policy',
  short_version_md: 'We keep **only** what we need.',
  body_md:
    '# What we collect\n\nYour profile. See [our page](https://legal.example.test/p).\n\n<script>steal()</script>Done.\n\n- Photos\n- Messages',
  status: 'published' as const,
  published_at: '2026-12-01T09:00:00Z',
  effective_at: '2026-12-15T09:00:00Z',
  is_material_change: false,
  reaccept_from: null,
  change_summary: null,
};

const ok = (data: unknown) => Promise.resolve({ data }) as never;

const renderScreen = async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  await render(
    <QueryClientProvider client={client}>
      <LegalDocument />
    </QueryClientProvider>,
  );
};

afterEach(() => onlineManager.setOnline(true));
beforeEach(() => {
  jest.clearAllMocks();
  mockKind = 'privacy';
  kv.remove(LEGAL_SAVED_KEY);
  useNetworkStore.setState({ online: true });
  usePreferencesStore.setState({ locale: 'en' });
});

describe('LG1–LG3 (P-1111)', () => {
  test('reads the document in the member’s language and draws it: title, version, short version, safe body', async () => {
    get.mockImplementation(() => ok(DOCUMENT));
    await renderScreen();
    expect(screen.getByTestId('screen.legal.privacy')).toBeOnTheScreen();
    expect(await screen.findByTestId('legal.title')).toHaveTextContent('Privacy Policy');
    expect(get).toHaveBeenCalledWith('/v1/legal/{kind}', {
      params: { path: { kind: 'privacy' }, query: { locale: 'en' } },
    });
    expect(screen.getByTestId('legal.version')).toHaveTextContent(
      /^Version 2\.1, in effect from 15 December 2026$/,
    );
    expect(screen.getByTestId('legal.short')).toHaveTextContent('We keep only what we need.');
    const body = screen.getByTestId('legal.body');
    expect(body).toHaveTextContent(/What we collect/);
    expect(body).toHaveTextContent(/Done\./);
    // No markup is drawn: the script and its contents are dropped.
    expect(body).not.toHaveTextContent(/steal|script/);
    // Headings are real headings; the header names the document.
    expect(screen.getAllByRole('header').map((node) => node.props.children)).toEqual(
      expect.arrayContaining(['Privacy Policy']),
    );
    expect(screen.getByRole('header', { name: 'What we collect' })).toBeOnTheScreen();
    expect(screen.queryByTestId('legal.loading')).toBeNull();
    expect(screen.queryByTestId('legal.error')).toBeNull();
  });

  test('a version not yet dated shows the version alone; an empty short version draws no box', async () => {
    mockKind = 'terms';
    get.mockImplementation(() =>
      ok({ ...DOCUMENT, kind: 'terms', title: 'Terms', effective_at: null, short_version_md: ' ' }),
    );
    await renderScreen();
    expect(await screen.findByTestId('legal.version')).toHaveTextContent(/^Version 2\.1$/);
    expect(screen.queryByTestId('legal.short')).toBeNull();
    expect(get).toHaveBeenCalledWith('/v1/legal/{kind}', {
      params: { path: { kind: 'terms' }, query: { locale: 'en' } },
    });
  });

  test('loading: a labelled progress skeleton until the document arrives', async () => {
    let answer: (value: unknown) => void = () => undefined;
    get.mockImplementation(
      () => new Promise((resolve) => (answer = (data) => resolve({ data }))) as never,
    );
    await renderScreen();
    const loading = screen.getByTestId('legal.loading');
    expect(loading.props.accessibilityRole).toBe('progressbar');
    expect(loading.props.accessibilityLabel).toBe('Privacy Policy');
    answer(DOCUMENT);
    expect(await screen.findByTestId('legal.title')).toBeOnTheScreen();
    expect(screen.queryByTestId('legal.loading')).toBeNull();
  });

  test('a failed read says why and Retry reads again', async () => {
    get
      .mockImplementationOnce(
        () =>
          Promise.reject(
            new AppError({
              reason: 'dependency_unavailable',
              status: 503,
              requestId: null,
              retry: 'never',
              fields: [],
              upsell: null,
              until: null,
              retryAfterSeconds: null,
            }),
          ) as never,
      )
      .mockImplementation(() => ok(DOCUMENT));
    await renderScreen();
    const error = await screen.findByTestId('legal.error');
    expect(error.props.accessibilityRole).toBe('alert');
    expect(screen.queryByTestId('legal.title')).toBeNull();
    await fireEvent.press(screen.getByTestId('legal.retry'));
    expect(await screen.findByTestId('legal.title')).toHaveTextContent('Privacy Policy');
    expect(screen.queryByTestId('legal.error')).toBeNull();
    expect(get).toHaveBeenCalledTimes(2);
  });

  test('offline with nothing kept: the read waits, the screen says so with Retry, and reads once back online', async () => {
    // As on a phone: `watchNetwork` tells the query client too, so the read waits (paused).
    onlineManager.setOnline(false);
    useNetworkStore.setState({ online: false });
    get.mockImplementation(() => ok(DOCUMENT));
    await renderScreen();
    expect(await screen.findByTestId('legal.error')).toHaveTextContent(
      "You're offline. Check your connection and try again.",
    );
    await fireEvent.press(screen.getByTestId('legal.retry'));
    expect(get).not.toHaveBeenCalled();
    await act(async () => {
      onlineManager.setOnline(true);
      useNetworkStore.setState({ online: true });
    });
    expect(await screen.findByTestId('legal.title')).toBeOnTheScreen();
    expect(get).toHaveBeenCalledTimes(1);
  });

  test('a read refused for no connection says the same', async () => {
    get.mockImplementation(() => Promise.reject(clientError('no_connection')) as never);
    await renderScreen();
    expect(await screen.findByTestId('legal.error')).toHaveTextContent(/You're offline/);
    expect(screen.getByTestId('legal.retry')).toBeOnTheScreen();
  });

  test('offline: the copy read before on this device is shown with its version', async () => {
    get.mockImplementation(() => ok(DOCUMENT));
    await readLegalDocument('privacy', 'en');
    expect(savedLegalDocument('privacy', 'en')?.version).toBe('2.1');
    useNetworkStore.setState({ online: false });
    get.mockImplementation(() => Promise.reject(clientError('no_connection')) as never);
    await renderScreen();
    // Drawn at once from the kept copy, not after the read.
    expect(screen.getByTestId('legal.title')).toHaveTextContent('Privacy Policy');
    expect(screen.getByTestId('legal.version')).toHaveTextContent(/Version 2\.1/);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(screen.getByTestId('legal.body')).toBeOnTheScreen();
    expect(screen.queryByTestId('legal.error')).toBeNull();
  });

  test('an unknown document is not found, with no read and no Retry', async () => {
    mockKind = 'cookies';
    await renderScreen();
    expect(screen.getByTestId('screen.legal.unknown')).toBeOnTheScreen();
    expect(screen.getByTestId('legal.error')).toHaveTextContent(
      "We couldn't find that. It may have been removed.",
    );
    expect(screen.queryByTestId('legal.retry')).toBeNull();
    expect(get).not.toHaveBeenCalled();
  });

  test('back goes back', async () => {
    get.mockImplementation(() => ok(DOCUMENT));
    await renderScreen();
    await fireEvent.press(screen.getByTestId('nav.back'));
    expect(mockRouter.back).toHaveBeenCalled();
  });
});

describe('lib/legal (P-1111)', () => {
  test('a document is kept per kind and language; another language has none', async () => {
    get.mockImplementation(() => ok(DOCUMENT));
    await readLegalDocument('privacy', 'en');
    expect(savedLegalDocument('privacy', 'en')?.title).toBe('Privacy Policy');
    expect(savedLegalDocument('privacy', 'fr')).toBeUndefined();
    expect(savedLegalDocument('terms', 'en')).toBeUndefined();
  });

  test('an answer that is not a legal document is refused and nothing is kept', async () => {
    get.mockImplementation(() => ok({ title: 'no id' }));
    await expect(readLegalDocument('terms', 'en')).rejects.toBeInstanceOf(AppError);
    expect(savedLegalDocument('terms', 'en')).toBeUndefined();
  });

  test('the routes', () => {
    expect(['terms', 'privacy', 'guidelines'].map((kind) => legalRoute(kind as never))).toEqual([
      '/legal/terms',
      '/legal/privacy',
      '/legal/guidelines',
    ]);
  });
});
