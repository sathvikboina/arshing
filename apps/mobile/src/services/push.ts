// Throttled Expo/FCM push nudge (spec §5). Payload carries only an allowlisted
// template, push token, and (for Moments) the sender's display name so the
// notification can read "New moment from [Name]". Zero audio, notes, or media.
import { CONFIG } from '../config';
import { getCoupleProfile } from '../storage/db';
import { Keystore } from '../storage/keystore';

export type PushTemplate = 'clip_waiting' | 'partner_here';

const EXPO_PUSH_TOKEN = /^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]+\]$/;

export async function sendPushNudge(
  template: PushTemplate,
  overrideToken?: string | null
): Promise<boolean> {
  try {
    const profile = await getCoupleProfile();
    const pushToken = overrideToken ?? profile?.partner_push_token ?? null;
    if (!pushToken || !EXPO_PUSH_TOKEN.test(pushToken)) return false;

    const [roomId, deviceId, token] = await Promise.all([
      Keystore.getRoomId(),
      Keystore.getDeviceId(),
      Keystore.getDeviceToken(),
    ]);
    if (!roomId || !deviceId || !token) return false;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), CONFIG.requestTimeoutMs);
    try {
      const res = await fetch(`${CONFIG.workerBaseUrl}/push-nudge`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'X-Arsh-Room-Id': roomId,
          'X-Arsh-Device-Id': deviceId,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          template,
          pushToken,
          ...(template === 'clip_waiting' && profile?.my_name?.trim()
            ? { senderName: profile.my_name.trim().slice(0, 40) }
            : {}),
        }),
        signal: controller.signal,
      });
      return res.ok;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Nudges are best-effort and must never block recording or UI.
    return false;
  }
}
