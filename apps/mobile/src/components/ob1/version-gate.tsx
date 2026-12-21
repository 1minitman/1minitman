import { usePathname, useRouter } from 'expo-router';
import { StyleSheet, View } from 'react-native';
import { recheckConfig, useConfigStore } from '@/lib/config';
import { blocks, ob1StateOf, readOnlyOf } from '@/lib/version-gate';
import { Ob1Blocking, ReadOnlyBanner } from './ob1-screen';

/**
 * OB1 while the app is in use (P-0719): when a refresh of the configuration turns a required
 * update or maintenance on, OB1 covers every screen; when it is over, the app starts again from
 * A0, so the session is restored as at launch. A0 shows OB1 itself at launch.
 */
export const VersionGate = () => {
  const config = useConfigStore((state) => state.config);
  const pathname = usePathname();
  const router = useRouter();
  const state = ob1StateOf(config);
  if (blocks(state) && pathname !== '/') {
    return (
      <View style={StyleSheet.absoluteFill} testID="ob1.overlay">
        <Ob1Blocking
          state={state!}
          check={() => recheckConfig()}
          onCleared={() => router.replace('/')}
        />
      </View>
    );
  }
  return null;
};

/** The read-only banner above the screens, while a read-only window is on. */
export const ReadOnlyGate = () => {
  const config = useConfigStore((state) => state.config);
  return readOnlyOf(config) ? <ReadOnlyBanner /> : null;
};
