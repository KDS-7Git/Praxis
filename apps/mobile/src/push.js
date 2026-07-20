// Push registration.
//
// The server already owns scheduling and delivery: contest reminders are
// dispatched hourly by apps/api, and POST /api/notify/devices infers the
// provider (expo | fcm) from the token's shape. This module's whole job is to
// obtain a token and hand it over — it must not schedule anything locally, or
// reminders would arrive twice and disagree.
import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import * as Device from 'expo-device';
import Constants from 'expo-constants';

import { registerDevice } from './api';

// Show reminders while the app is foregrounded; otherwise a notification that
// arrives during use is silently swallowed.
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowAlert: true,
    shouldPlaySound: false,
    shouldSetBadge: false,
  }),
});

/** Permission denial is a state to render, not an exception to throw. */
export const PUSH_STATES = {
  IDLE: 'idle',
  UNSUPPORTED: 'unsupported',
  DENIED: 'denied',
  GRANTED: 'granted',
  ERROR: 'error',
};

function deviceLabel() {
  const name = Device.deviceName || Device.modelName || 'Unknown device';
  return `${name} (${Platform.OS})`;
}

/** The `platform` the API expects: 'android' | 'ios' | 'web'. */
function apiPlatform() {
  return Platform.OS === 'ios' ? 'ios' : Platform.OS === 'android' ? 'android' : 'web';
}

async function ensureAndroidChannel() {
  if (Platform.OS !== 'android') return;
  // Android 8+ drops notifications posted to a channel that does not exist.
  await Notifications.setNotificationChannelAsync('default', {
    name: 'Contest reminders',
    importance: Notifications.AndroidImportance.DEFAULT,
    vibrationPattern: [0, 250, 250, 250],
    lightColor: '#37d693',
  });
}

/**
 * Ask for permission, get an Expo push token, register it with the backend.
 *
 * @returns {Promise<{state:string, token?:string, device?:object, error?:string}>}
 */
export async function registerForPush() {
  // A simulator has no APNs/FCM registration to offer; say so rather than
  // failing with an opaque native error.
  if (!Device.isDevice) {
    return { state: PUSH_STATES.UNSUPPORTED, error: 'Push needs a physical device — simulators cannot receive it.' };
  }

  try {
    await ensureAndroidChannel();

    const existing = await Notifications.getPermissionsAsync();
    let status = existing.status;
    if (status !== 'granted') {
      // Only ask if we can: once denied, requesting again is a no-op on both
      // platforms and the user has to go to system settings.
      if (existing.canAskAgain === false) {
        return { state: PUSH_STATES.DENIED, error: 'Notifications are blocked in system settings.' };
      }
      status = (await Notifications.requestPermissionsAsync()).status;
    }
    if (status !== 'granted') {
      return { state: PUSH_STATES.DENIED, error: 'Notification permission was declined.' };
    }

    // SDK 49+ will not mint an Expo push token without a project id. It comes
    // from app.json once the project is EAS-linked; the env var is the escape
    // hatch for a checkout that is not, so this needs no source edit.
    const projectId = process.env.EXPO_PUBLIC_EAS_PROJECT_ID
      || Constants?.expoConfig?.extra?.eas?.projectId
      || Constants?.easConfig?.projectId;
    if (!projectId) {
      return {
        state: PUSH_STATES.ERROR,
        error: 'No EAS project id. Run `eas init` in apps/mobile, or set EXPO_PUBLIC_EAS_PROJECT_ID.',
      };
    }
    const tokenRes = await Notifications.getExpoPushTokenAsync({ projectId });
    const token = tokenRes.data;

    const res = await registerDevice(token, apiPlatform(), deviceLabel());
    return { state: PUSH_STATES.GRANTED, token, device: res && res.device };
  } catch (e) {
    return { state: PUSH_STATES.ERROR, error: String((e && e.message) || e) };
  }
}

/**
 * Route a notification tap.
 *
 * The server sends contest reminders; `data.kind` tells us where to land. An
 * unrecognised payload falls back to Today rather than doing nothing, so a tap
 * always visibly responds.
 */
export function targetForNotification(response) {
  const data = response?.notification?.request?.content?.data || {};
  if (data.kind === 'contest' || data.contestId || data.platform) return { tab: 'Contests' };
  if (data.kind === 'plan' || data.kind === 'daily') return { tab: 'Today' };
  return { tab: 'Today' };
}

export function addNotificationTapListener(fn) {
  const sub = Notifications.addNotificationResponseReceivedListener(fn);
  return () => sub.remove();
}

/** A tap that launched the app from cold start is not delivered to the listener. */
export async function getInitialNotification() {
  try {
    return await Notifications.getLastNotificationResponseAsync();
  } catch (e) {
    return null;
  }
}
