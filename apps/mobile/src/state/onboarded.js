import AsyncStorage from '@react-native-async-storage/async-storage';

const KEY = 'accofinder.onboarded';

/**
 * The one place the first-run flag is spelled. Onboarding writes it, the root layout reads
 * it, and a storage failure on either side is treated as "show onboarding again" — never
 * as an error the user has to understand.
 */
export async function isOnboarded() {
  try {
    return (await AsyncStorage.getItem(KEY)) === 'true';
  } catch {
    return true; // storage is broken; do not trap the user in a welcome loop
  }
}

export async function markOnboarded() {
  try {
    await AsyncStorage.setItem(KEY, 'true');
  } catch {
    // Best-effort: the screen still leaves, the welcome may simply show again next start.
  }
}
