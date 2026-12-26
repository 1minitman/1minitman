import { render, screen } from '@testing-library/react-native';
import { AccessibilityInfo, Platform } from 'react-native';
import { plainText, Text } from './text';

// P-1076 (1MM-STD-03 section 7.4 rule 5): iOS has no live regions, so a live-region Text says its
// words itself there, each time they change; Android's TalkBack reads the live region.
const os = Platform.OS;
let announce: jest.SpyInstance;
beforeEach(() => {
  announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility').mockImplementation(() => {});
});
afterEach(() => {
  Platform.OS = os;
  announce.mockRestore();
});

test('iOS: a live-region Text says its words, and says them again when they change', async () => {
  Platform.OS = 'ios';
  await render(<Text accessibilityLiveRegion="polite">3 people match</Text>);
  expect(announce).toHaveBeenCalledWith('3 people match');
  await screen.rerender(<Text accessibilityLiveRegion="polite">5 people match</Text>);
  expect(announce).toHaveBeenLastCalledWith('5 people match');
  expect(announce).toHaveBeenCalledTimes(2);
});

test('iOS: the same words again are not said twice', async () => {
  Platform.OS = 'ios';
  await render(<Text accessibilityLiveRegion="polite">Saved</Text>);
  await screen.rerender(<Text accessibilityLiveRegion="polite">Saved</Text>);
  expect(announce).toHaveBeenCalledTimes(1);
});

test('no live region, or Android: nothing is said by the Text itself', async () => {
  Platform.OS = 'ios';
  await render(<Text>Plain text</Text>);
  Platform.OS = 'android';
  await render(<Text accessibilityLiveRegion="polite">Android reads it</Text>);
  expect(announce).not.toHaveBeenCalled();
});

test('plainText: words from string and number children only', () => {
  expect(plainText(['3', ' of ', 5])).toBe('3 of 5');
  expect(plainText(null)).toBeNull();
  expect(plainText(['a', <Text key="x">b</Text>])).toBeNull();
});
