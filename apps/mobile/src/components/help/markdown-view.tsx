import { Text } from '@1minitman/ui-native';
import { useRouter, type Href } from 'expo-router';
import { Linking, Text as NativeText, View } from 'react-native';
import { parseMarkdown, type Span } from '@/lib/help-markdown';

/** One run of text; a checked link is pressable, everything else is plain text. */
const SpanView = ({ span, index }: { span: Span; index: number }) => {
  const router = useRouter();
  const link = span.link;
  if (!link) {
    return (
      <NativeText key={index} style={span.bold ? { fontWeight: '700' } : undefined}>
        {span.text}
      </NativeText>
    );
  }
  return (
    <NativeText
      key={index}
      accessibilityRole="link"
      style={{ textDecorationLine: 'underline', fontWeight: span.bold ? '700' : undefined }}
      onPress={() =>
        link.kind === 'web'
          ? void Linking.openURL(link.href).catch(() => undefined)
          : router.push(link.route as Href)
      }
      testID="help.link"
    >
      {span.text}
    </NativeText>
  );
};

/** H1A's body (P-0718): the safe Markdown subset of `lib/help-markdown.ts`. */
export const MarkdownView = ({ markdown, testID }: { markdown: string | null; testID: string }) => (
  <View className="gap-3" testID={testID}>
    {parseMarkdown(markdown).map((block, index) => {
      const spans = block.spans.map((span, at) => <SpanView key={at} span={span} index={at} />);
      if (block.kind === 'heading') {
        return (
          <Text key={index} variant={block.level === 1 ? 'h2' : 'h3'} accessibilityRole="header">
            {spans}
          </Text>
        );
      }
      if (block.kind === 'item') {
        return (
          <Text key={index}>
            {'• '}
            {spans}
          </Text>
        );
      }
      return <Text key={index}>{spans}</Text>;
    })}
  </View>
);
