import { fireEvent, render, screen } from '@testing-library/react-native';
import { UpsellButton } from './upsell-button';

// P-1436: the upsell button against a stand-in router.
const mockRouter = { push: jest.fn() };
jest.mock('expo-router', () => ({ useRouter: () => mockRouter }));

beforeEach(() => jest.clearAllMocks());

test.each([
  ['D15?plan=premium', 'Get Premium', '/upgrade/plans?plan=premium'],
  ['D15?plan=gold', 'Get Gold', '/upgrade/plans?plan=gold'],
  ['D15', 'See plans', '/upgrade/plans'],
])('%s: "%s" opens %s', async (upsell, label, href) => {
  await render(<UpsellButton upsell={upsell} testID="u" />);
  expect(screen.getByTestId('u')).toHaveTextContent(label);
  await fireEvent.press(screen.getByTestId('u'));
  expect(mockRouter.push).toHaveBeenCalledWith(href);
});

test.each(['B0', 'D99', 'BL3-Compare', null, undefined])(
  '%s: no button, and nothing breaks',
  async (upsell) => {
    await render(<UpsellButton upsell={upsell} testID="u" />);
    expect(screen.queryByTestId('u')).toBeNull();
  },
);
