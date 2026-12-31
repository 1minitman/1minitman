import { themes } from '@1minitman/tokens';
import { fireEvent, render, renderHook, screen } from '@testing-library/react-native';
import * as ReactNative from 'react-native';
import { Button } from './button';
import { EmptyState } from './empty-state';
import { Text } from './text';
import { ThemeProvider, useScheme, useThemeColor } from './theme';

const withScheme = (scheme: 'light' | 'dark' | null) =>
  jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue(scheme);

afterEach(() => jest.restoreAllMocks());

describe('Text', () => {
  it('scales with the system text size up to 200% and no further', async () => {
    await render(<Text>Hello</Text>);
    expect(screen.getByText('Hello').props.maxFontSizeMultiplier).toBe(2);
  });

  it('uses the body style by default and the secondary colour when muted', async () => {
    await render(
      <>
        <Text>Body</Text>
        <Text variant="h1" muted className="text-center">
          Heading
        </Text>
      </>,
    );
    expect(screen.getByText('Body').props.className).toContain('font-body');
    expect(screen.getByText('Body').props.className).toContain('text-fg ');
    const heading = screen.getByText('Heading').props.className as string;
    // P-1327: the h1 style as one token class (size, line height and letter spacing).
    expect(heading).toContain('text-h1');
    expect(heading).toContain('text-fg-2');
    expect(heading).toContain('text-center');
  });
});

describe('Button', () => {
  it('is a button named by its label and calls onPress', async () => {
    const onPress = jest.fn();
    await render(<Button label="Try again" testID="test.retry" onPress={onPress} />);

    const button = screen.getByRole('button', { name: 'Try again' });
    expect(button.props.testID).toBe('test.retry');
    await fireEvent.press(button);
    expect(onPress).toHaveBeenCalledTimes(1);
  });

  it('says it is disabled and ignores a press', async () => {
    const onPress = jest.fn();
    await render(<Button label="Send" testID="test.send" disabled onPress={onPress} />);

    const button = screen.getByRole('button', { name: 'Send' });
    expect(button.props.accessibilityState).toEqual({ disabled: true });
    await fireEvent.press(button);
    expect(onPress).not.toHaveBeenCalled();
  });

  it('has a primary and a secondary look', async () => {
    await render(
      <>
        <Button label="Primary" testID="test.primary" />
        <Button label="Secondary" testID="test.secondary" variant="secondary" />
      </>,
    );
    expect(screen.getByTestId('test.primary').props.className).toContain('bg-inverse-bg');
    expect(screen.getByTestId('test.secondary').props.className).toContain('border-border-strong');
    // 48 px high: above the 44 px touch target.
    // P-1075 (1MM-STD-03 section 7.1): at least 48 px, and it grows with the text: never a fixed height.
    expect(screen.getByTestId('test.primary').props.className).toContain('min-h-12');
    expect(screen.getByTestId('test.primary').props.className).not.toMatch(/(^| )h-\d/);
  });
});

describe('Button, ghost', () => {
  it('is a text button: no fill and no border, still 48 px and still a button', async () => {
    await render(
      <Button label="Open phone settings" variant="ghost" testID="b" onPress={() => {}} />,
    );
    const button = screen.getByTestId('b');
    expect(button.props.className).toContain('h-12');
    expect(button.props.className).not.toContain('bg-inverse-bg');
    expect(button.props.className).not.toContain('border');
    expect(button.props.accessibilityRole).toBe('button');
    expect(screen.getByText('Open phone settings').props.className).toContain('text-fg');
  });
});

describe('EmptyState', () => {
  it('shows the title alone', async () => {
    await render(<EmptyState title="Nothing here yet" testID="test.empty" />);
    expect(screen.getByTestId('test.empty')).toBeTruthy();
    expect(screen.getByText('Nothing here yet')).toBeTruthy();
  });

  it('shows the message and the action when given', async () => {
    await render(
      <EmptyState
        title="Nothing here yet"
        message="Check back soon."
        action={<Button label="Refresh" testID="test.refresh" />}
      />,
    );
    expect(screen.getByText('Check back soon.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
  });
});

describe('theme', () => {
  it('follows the device: dark when it is dark, light otherwise', async () => {
    withScheme('dark');
    expect((await renderHook(() => useScheme())).result.current).toBe('dark');
    expect((await renderHook(() => useThemeColor('bg'))).result.current).toBe(themes.dark.bg);

    withScheme(null);
    expect((await renderHook(() => useScheme())).result.current).toBe('light');
    expect((await renderHook(() => useThemeColor('bg'))).result.current).toBe(themes.light.bg);
  });

  it('wraps its children', async () => {
    withScheme('light');
    await render(
      <ThemeProvider>
        <Text>Inside</Text>
      </ThemeProvider>,
    );
    expect(screen.getByText('Inside')).toBeTruthy();
  });
});

describe('Button, a long label (P-1075; P-1081 M-18)', () => {
  it('wraps and grows rather than clip: no fixed height, no line limit, centred', async () => {
    const label = 'Accepter la demande de Chukwuemeka Adebayo-Okonkwo et ouvrir la conversation';
    await render(<Button label={label} testID="test.long" />);
    const button = screen.getByTestId('test.long');
    expect(button.props.className).toContain('min-h-12');
    expect(button.props.className).not.toMatch(/(^| )h-\d/);
    const text = screen.getByText(label);
    expect(text.props.numberOfLines).toBeUndefined();
    expect(text.props.className).toContain('text-center');
  });
});
