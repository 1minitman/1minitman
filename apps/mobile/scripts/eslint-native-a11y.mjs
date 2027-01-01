/**
 * Accessibility lint for React Native (P-1383, TRX-1158; GAP-STD04-02, 1MM-STD-04 section 13).
 * Four rules, all errors, loaded by the root `eslint.config.mjs` for `apps/mobile` and
 * `packages/ui-native`. They are written here rather than taken from a community plugin: the one
 * that exists (eslint-plugin-react-native-a11y 3.5.1) supports ESLint 8 at most and crashed on this
 * app's code (coordinator, 31 Dec 2026). Tests: `eslint-native-a11y.test.mjs` (RuleTester).
 *
 * A screen reader needs four things the type checker does not enforce:
 *  1. `pressable-role-and-label`: something you can press says what it is (a role) and what it does
 *     (a label, or a `Text` inside it that is read as the label).
 *  2. `image-label-or-hidden`: an image is described, or deliberately hidden from screen readers,
 *     or sits inside an element that carries a label.
 *  3. `text-input-label`: a text field has a label of its own; a placeholder is not one.
 *  4. `tab-screen-label` (P-1403, TRX-1178): a tab screen sets `tabBarAccessibilityLabel` in
 *     options written out in place; without it iOS builds the label from the button's parts.
 *
 * An element whose props come partly from a spread (`{...props}`) is not checked: the spread may
 * carry the props. An element hidden from screen readers (`accessible={false}`,
 * `importantForAccessibility="no"` or `"no-hide-descendants"`, `aria-hidden`,
 * `accessibilityElementsHidden`) needs no role or label.
 */

const PRESSABLE =
  /^(Pressable|TouchableOpacity|TouchableHighlight|TouchableWithoutFeedback|TouchableNativeFeedback|RectButton|BorderlessButton|BaseButton)$/;
const IMAGE = /^(Image|ExpoImage|RemoteImage)$/;
const TEXT_INPUT = /^TextInput$/;
/** Elements whose text a screen reader reads out as the label of a pressable around them. */
const TEXT = /(^|\.)(Text|Trans)$|Text$/;

const LABEL_PROPS = [
  'accessibilityLabel',
  'aria-label',
  'accessibilityLabelledBy',
  'aria-labelledby',
];
const ROLE_PROPS = ['accessibilityRole', 'role'];

/** `Animated.Image` → `Image`; `Pressable` → `Pressable`. */
const elementName = (name) => {
  if (name.type === 'JSXIdentifier') return name.name;
  if (name.type === 'JSXMemberExpression') return name.property.name;
  return '';
};

const hasSpread = (opening) => opening.attributes.some((a) => a.type === 'JSXSpreadAttribute');

const attr = (opening, names) =>
  opening.attributes.find(
    (a) =>
      a.type === 'JSXAttribute' && a.name.type === 'JSXIdentifier' && names.includes(a.name.name),
  );

/** The literal value of an attribute, if it has one: `x="a"`, `x={'a'}`, `x={false}`; bare `x` is true. */
const literal = (attribute) => {
  if (!attribute) return undefined;
  if (attribute.value === null) return true;
  if (attribute.value.type === 'Literal') return attribute.value.value;
  if (
    attribute.value.type === 'JSXExpressionContainer' &&
    attribute.value.expression.type === 'Literal'
  ) {
    return attribute.value.expression.value;
  }
  return undefined;
};

/** A prop that is present and not empty: not "", false, null or `undefined`. */
const present = (opening, names) => {
  const found = attr(opening, names);
  if (!found) return false;
  const expression = found.value?.type === 'JSXExpressionContainer' ? found.value.expression : null;
  if (expression?.type === 'Identifier' && expression.name === 'undefined') return false;
  const value = literal(found);
  return !(typeof value === 'string' && value.trim() === '') && value !== false && value !== null;
};

const hidden = (opening) => {
  if (literal(attr(opening, ['accessible'])) === false) return true;
  const important = literal(attr(opening, ['importantForAccessibility']));
  if (important === 'no' || important === 'no-hide-descendants') return true;
  if (literal(attr(opening, ['aria-hidden'])) === true) return true;
  if (literal(attr(opening, ['accessibilityElementsHidden'])) === true) return true;
  return false;
};

/** Whether the children carry words a screen reader reads: a Text-like element, or `{children}`. */
const hasTextChild = (element) =>
  element.children.some((child) => {
    if (child.type === 'JSXText') return child.value.trim() !== '';
    if (child.type === 'JSXElement') {
      return TEXT.test(elementName(child.openingElement.name)) || hasTextChild(child);
    }
    if (child.type === 'JSXFragment') return hasTextChild(child);
    if (child.type === 'JSXExpressionContainer') {
      const e = child.expression;
      if (e.type === 'Identifier' && e.name === 'children') return true;
      if (
        e.type === 'MemberExpression' &&
        e.property.type === 'Identifier' &&
        e.property.name === 'children'
      ) {
        return true;
      }
      // `{cond ? <Text/> : <Text/>}` and `{cond && <Text/>}`.
      const branches =
        e.type === 'ConditionalExpression'
          ? [e.consequent, e.alternate]
          : e.type === 'LogicalExpression'
            ? [e.right]
            : [];
      return branches.some(
        (b) =>
          (b.type === 'JSXElement' &&
            (TEXT.test(elementName(b.openingElement.name)) || hasTextChild(b))) ||
          (b.type === 'JSXFragment' && hasTextChild(b)),
      );
    }
    return false;
  });

/** An ancestor JSX element that is itself labelled (its label is read for everything inside). */
const insideLabelled = (node) => {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (parent.type === 'JSXElement' && present(parent.openingElement, LABEL_PROPS)) return true;
  }
  return false;
};

const pressableRoleAndLabel = {
  meta: {
    type: 'problem',
    docs: { description: 'A pressable element has an accessibility role and a label.' },
    schema: [],
    messages: {
      role: '{{name}} needs accessibilityRole (or role), so a screen reader says what it is (P-1383).',
      label:
        '{{name}} needs accessibilityLabel (or aria-label), or a Text inside it, so a screen reader says what it does (P-1383).',
    },
  },
  create(context) {
    return {
      JSXElement(node) {
        const opening = node.openingElement;
        const name = elementName(opening.name);
        if (!PRESSABLE.test(name) || hasSpread(opening) || hidden(opening)) return;
        if (!present(opening, ROLE_PROPS)) {
          context.report({ node: opening, messageId: 'role', data: { name } });
        }
        if (!present(opening, LABEL_PROPS) && !hasTextChild(node)) {
          context.report({ node: opening, messageId: 'label', data: { name } });
        }
      },
    };
  },
};

const imageLabelOrHidden = {
  meta: {
    type: 'problem',
    docs: { description: 'An image is described or hidden from screen readers.' },
    schema: [],
    messages: {
      image:
        '{{name}} needs accessibilityLabel (or alt), or to be hidden from screen readers (accessible={false}), unless it sits inside a labelled element (P-1383).',
    },
  },
  create(context) {
    return {
      JSXElement(node) {
        const opening = node.openingElement;
        const name = elementName(opening.name);
        if (!IMAGE.test(name) || hasSpread(opening) || hidden(opening)) return;
        if (present(opening, [...LABEL_PROPS, 'alt'])) return;
        if (insideLabelled(node)) return;
        context.report({ node: opening, messageId: 'image', data: { name } });
      },
    };
  },
};

const textInputLabel = {
  meta: {
    type: 'problem',
    docs: { description: 'A text field has its own accessibility label.' },
    schema: [],
    messages: {
      label:
        'TextInput needs accessibilityLabel (or aria-label / aria-labelledby): a placeholder is not a label (P-1383).',
    },
  },
  create(context) {
    return {
      JSXElement(node) {
        const opening = node.openingElement;
        if (!TEXT_INPUT.test(elementName(opening.name)) || hasSpread(opening) || hidden(opening)) {
          return;
        }
        if (!present(opening, LABEL_PROPS)) {
          context.report({ node: opening, messageId: 'label' });
        }
      },
    };
  },
};

/** `Tabs.Screen`, `Tab.Screen`, `BottomTab.Screen`: a screen of a tab navigator. */
const TAB_NAVIGATOR = /Tabs?$/;

/** The object an `options` value spells out: `{…}`, or `() => ({…})`. Anything else is unknown. */
const optionsObject = (attribute) => {
  const e = attribute?.value?.type === 'JSXExpressionContainer' ? attribute.value.expression : null;
  if (e?.type === 'ObjectExpression') return e;
  if (
    (e?.type === 'ArrowFunctionExpression' || e?.type === 'FunctionExpression') &&
    e.body.type === 'ObjectExpression'
  ) {
    return e.body;
  }
  return null;
};

const tabScreenLabel = {
  meta: {
    type: 'problem',
    docs: { description: 'A tab screen sets its tab button’s accessibility label itself.' },
    schema: [],
    messages: {
      label:
        '{{name}} needs tabBarAccessibilityLabel in its options, written out there (not from a spread): without it iOS builds a label from the button’s parts, such as ", , Groups" (P-1403).',
    },
  },
  create(context) {
    return {
      JSXElement(node) {
        const opening = node.openingElement;
        const n = opening.name;
        if (
          n.type !== 'JSXMemberExpression' ||
          n.property.name !== 'Screen' ||
          n.object.type !== 'JSXIdentifier' ||
          !TAB_NAVIGATOR.test(n.object.name)
        ) {
          return;
        }
        const options = optionsObject(attr(opening, ['options']));
        const label = options?.properties.find(
          (p) =>
            p.type === 'Property' &&
            !p.computed &&
            ((p.key.type === 'Identifier' && p.key.name === 'tabBarAccessibilityLabel') ||
              (p.key.type === 'Literal' && p.key.value === 'tabBarAccessibilityLabel')),
        );
        const empty =
          label &&
          ((label.value.type === 'Identifier' && label.value.name === 'undefined') ||
            (label.value.type === 'Literal' &&
              (label.value.value === null ||
                (typeof label.value.value === 'string' && label.value.value.trim() === ''))));
        if (!label || empty) {
          context.report({
            node: opening,
            messageId: 'label',
            data: { name: `${n.object.name}.Screen` },
          });
        }
      },
    };
  },
};

export default {
  meta: { name: '1minitman-native-a11y' },
  rules: {
    'pressable-role-and-label': pressableRoleAndLabel,
    'image-label-or-hidden': imageLabelOrHidden,
    'text-input-label': textInputLabel,
    'tab-screen-label': tabScreenLabel,
  },
};
