import { ESLint, RuleTester } from 'eslint';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import tseslint from 'typescript-eslint';
import plugin from './eslint-native-a11y.mjs';

// P-1383 (TRX-1158): the React Native accessibility rules, with ESLint's own RuleTester.
RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;
RuleTester.afterAll = after;

const tester = new RuleTester({
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
});

const { rules } = plugin;

tester.run('pressable-role-and-label', rules['pressable-role-and-label'], {
  valid: [
    // A role and a label.
    '<Pressable accessibilityRole="button" accessibilityLabel="Close" onPress={f} />',
    // The newer props.
    '<Pressable role="button" aria-label="Close" onPress={f} />',
    // A Text inside is read as the label, at any depth, and in either branch of a condition.
    '<Pressable accessibilityRole="button" onPress={f}><View><Text>Save</Text></View></Pressable>',
    '<Pressable accessibilityRole="link" onPress={f}>{ok ? <Text>Yes</Text> : <Text>No</Text>}</Pressable>',
    '<Pressable accessibilityRole="button" onPress={f}>{ok && <Text>Yes</Text>}</Pressable>',
    // Text-like components (Trans, ErrorText).
    '<TouchableOpacity accessibilityRole="button" onPress={f}><ErrorText>Retry</ErrorText></TouchableOpacity>',
    // A wrapper that passes its children through.
    '<Pressable accessibilityRole="button" onPress={f}>{children}</Pressable>',
    '<Pressable accessibilityRole="button" onPress={f}>{props.children}</Pressable>',
    // Hidden from screen readers: no role or label needed.
    '<Pressable accessible={false} onPress={f} />',
    '<Pressable importantForAccessibility="no-hide-descendants" onPress={f} />',
    '<Pressable aria-hidden onPress={f} />',
    // Props from a spread are not known here.
    '<Pressable {...props} />',
    // Not a pressable.
    '<View onTouchEnd={f} />',
  ],
  invalid: [
    {
      code: '<Pressable onPress={f}><Text>Save</Text></Pressable>',
      errors: [{ messageId: 'role', data: { name: 'Pressable' } }],
    },
    {
      code: '<Pressable accessibilityRole="button" onPress={f} />',
      errors: [{ messageId: 'label' }],
    },
    {
      code: '<Pressable onPress={f}><Icon /></Pressable>',
      errors: [{ messageId: 'role' }, { messageId: 'label' }],
    },
    // An empty label is no label; an icon is not words.
    {
      code: '<TouchableOpacity accessibilityRole="button" accessibilityLabel="" onPress={f}><Icon /></TouchableOpacity>',
      errors: [{ messageId: 'label', data: { name: 'TouchableOpacity' } }],
    },
    // A role of "none" without hiding still leaves an empty stop.
    {
      code: '<Pressable accessibilityRole="none" onPress={f} />',
      errors: [{ messageId: 'label' }],
    },
    // `accessible={true}` is not hiding.
    {
      code: '<Pressable accessible onPress={f} />',
      errors: [{ messageId: 'role' }, { messageId: 'label' }],
    },
    // A variable child may or may not be words: say so with a label, or disable with a reason.
    {
      code: '<Pressable accessibilityRole="button" onPress={f}>{body}</Pressable>',
      errors: [{ messageId: 'label' }],
    },
    // Every kind of pressable, and member names.
    ...[
      'TouchableHighlight',
      'TouchableWithoutFeedback',
      'TouchableNativeFeedback',
      'RectButton',
      'BorderlessButton',
      'BaseButton',
      'Animated.Pressable',
    ].map((name) => ({
      code: `<${name} onPress={f}><Text>Go</Text></${name}>`,
      errors: [{ messageId: 'role' }],
    })),
  ],
});

tester.run('image-label-or-hidden', rules['image-label-or-hidden'], {
  valid: [
    '<Image source={a} accessibilityLabel="The 1minitman wordmark" />',
    '<Image source={a} alt="A photo of Ada" />',
    '<RemoteImage uri={u} aria-label="Ada\'s photo" />',
    '<Image source={a} accessible={false} />',
    '<ExpoImage source={a} importantForAccessibility="no" />',
    '<Animated.Image source={a} accessibilityElementsHidden />',
    // Inside a labelled element, whose label is read for everything in it.
    '<View accessible accessibilityLabel="Welcome to 1minitman"><Image source={a} /></View>',
    '<Pressable accessibilityRole="button" accessibilityLabel="Open"><View><RemoteImage uri={u} /></View></Pressable>',
    '<Image {...props} />',
  ],
  invalid: [
    { code: '<Image source={a} />', errors: [{ messageId: 'image', data: { name: 'Image' } }] },
    {
      code: '<RemoteImage uri={u} />',
      errors: [{ messageId: 'image', data: { name: 'RemoteImage' } }],
    },
    { code: '<Image source={a} accessibilityLabel="" />', errors: [{ messageId: 'image' }] },
    { code: '<Animated.Image source={a} accessible />', errors: [{ messageId: 'image' }] },
    // An unlabelled parent does not describe it.
    { code: '<View><Image source={a} /></View>', errors: [{ messageId: 'image' }] },
  ],
});

tester.run('text-input-label', rules['text-input-label'], {
  valid: [
    '<TextInput accessibilityLabel="Email" />',
    '<TextInput aria-label="Email" placeholder="you@example.com" />',
    '<TextInput aria-labelledby="email.label" />',
    '<TextInput accessibilityLabelledBy="email.label" />',
    '<TextInput accessible={false} />',
    '<TextInput {...input} />',
  ],
  invalid: [
    { code: '<TextInput placeholder="Email" />', errors: [{ messageId: 'label' }] },
    { code: '<TextInput accessibilityLabel="" />', errors: [{ messageId: 'label' }] },
    { code: '<TextInput accessibilityLabel={undefined} />', errors: [{ messageId: 'label' }] },
  ],
});

tester.run('tab-screen-label', rules['tab-screen-label'], {
  valid: [
    // The label written out in the options, as a value or from a function of the route.
    '<Tabs.Screen name="groups" options={{ title: t, tabBarAccessibilityLabel: label }} />',
    '<Tabs.Screen name="groups" options={() => ({ tabBarAccessibilityLabel: label })} />',
    // A spread beside the label is fine: the label itself is written out.
    '<Tab.Screen name="me" options={{ ...rest, tabBarAccessibilityLabel: labelOf(tab) }} />',
    // Not a tab screen: a stack's screen is not checked.
    '<Stack.Screen name="settings" options={{ title: t }} />',
  ],
  invalid: [
    // P-1403: no label, so iOS reads ", , Groups".
    {
      code: '<Tabs.Screen name="groups" options={{ title: t, tabBarLabel: render }} />',
      errors: [{ messageId: 'label' }],
    },
    // A label only from a spread cannot be seen: it may be missing (it was, for tabs without a badge).
    {
      code: '<Tabs.Screen name="groups" options={{ title: t, ...badgeOf(tab) }} />',
      errors: [{ messageId: 'label' }],
    },
    // Options that are not written out, or none at all.
    { code: '<Tabs.Screen name="groups" options={opts} />', errors: [{ messageId: 'label' }] },
    { code: '<BottomTab.Screen name="groups" />', errors: [{ messageId: 'label' }] },
    // An empty label is no label.
    {
      code: '<Tabs.Screen name="groups" options={{ tabBarAccessibilityLabel: undefined }} />',
      errors: [{ messageId: 'label' }],
    },
    {
      code: '<Tabs.Screen name="groups" options={{ tabBarAccessibilityLabel: "" }} />',
      errors: [{ messageId: 'label' }],
    },
  ],
});

// The root config turns the four rules on as errors for app and ui-native code, and leaves tests
// out: dropping or weakening the block fails here.
describe('the root eslint.config.mjs', () => {
  const root = fileURLToPath(new URL('../../..', import.meta.url));
  const eslint = new ESLint({ cwd: root });
  const names = Object.keys(rules).map((rule) => `1minitman-a11y/${rule}`);

  for (const file of [
    'apps/mobile/src/app/profile/edit.tsx',
    'apps/mobile/src/components/set-up/birthday-screen.tsx',
    'packages/ui-native/src/button.tsx',
    'apps/mobile/src/app/(tabs)/_layout.tsx',
  ]) {
    it(`checks ${file} with all four rules as errors`, async () => {
      const config = await eslint.calculateConfigForFile(join(root, file));
      for (const name of names) {
        const setting = config.rules?.[name];
        assert.equal(Array.isArray(setting) ? setting[0] : setting, 2, name);
      }
    });
  }

  it('leaves test files out', async () => {
    const config = await eslint.calculateConfigForFile(
      join(root, 'apps/mobile/src/components/chat/chat-screen.test.tsx'),
    );
    for (const name of names) assert.equal(config.rules?.[name], undefined, name);
  });
});
