import { useLocalSearchParams } from 'expo-router';
import { LocationOffScreen, locationOffCause } from '@/components/set-up/location-off-screen';

/** OB3 · Location is off: `?cause=denied|off|approximate` (MOD-03-MOB-05). */
export default function LocationOff() {
  const { cause } = useLocalSearchParams<{ cause?: string }>();
  return <LocationOffScreen cause={locationOffCause(cause)} />;
}
