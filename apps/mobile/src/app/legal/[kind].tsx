import { useLocalSearchParams } from 'expo-router';
import { LegalDocumentScreen } from '@/components/legal/legal-document-screen';

/** LG1–LG3, read-only (P-1111): `/legal/terms`, `/legal/privacy`, `/legal/guidelines`. */
export default function LegalDocument() {
  const { kind } = useLocalSearchParams<{ kind: string }>();
  return <LegalDocumentScreen kind={kind} />;
}
