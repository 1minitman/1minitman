import { render, screen } from '@testing-library/react-native';
import { TabPlaceholder } from './tab-placeholder';

describe('TabPlaceholder', () => {
  it('names the tab and says which screen is not built yet, under an id a flow can find', async () => {
    await render(<TabPlaceholder title="Specs" screen="D1" />);

    expect(screen.getByTestId('screen.D1')).toBeOnTheScreen();
    expect(screen.getByText('Specs')).toBeOnTheScreen();
    expect(screen.getByText('Screen D1 is not built yet.')).toBeOnTheScreen();
  });
});
