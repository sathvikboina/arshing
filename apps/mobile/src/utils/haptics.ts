// Safe Phase 2 warm-haptics wrapper. Every call is no-op when the user's
// persisted haptics toggle is off, and all native/hardware errors (including
// missing equipment or Node/test shims) are swallowed so UI flows never throw.
import * as ExpoHaptics from 'expo-haptics';
import { preferences } from '../services/preferences';

type ImpactStyle = (typeof ExpoHaptics.ImpactFeedbackStyle)[keyof typeof ExpoHaptics.ImpactFeedbackStyle];
type NotificationType =
  (typeof ExpoHaptics.NotificationFeedbackType)[keyof typeof ExpoHaptics.NotificationFeedbackType];

function hapticsEnabled(): boolean {
  try {
    return preferences.get().hapticsEnabled !== false;
  } catch {
    return true;
  }
}

function safeFire(run: () => Promise<unknown> | void): void {
  if (!hapticsEnabled()) return;
  try {
    const result = run();
    if (result && typeof (result as Promise<unknown>).catch === 'function') {
      void (result as Promise<unknown>).catch(() => undefined);
    }
  } catch {
    // Haptics are decorative; never surface native/hardware failures.
  }
}

export function hapticImpact(style: ImpactStyle = ExpoHaptics.ImpactFeedbackStyle.Light): void {
  safeFire(() => {
    if (!ExpoHaptics || typeof ExpoHaptics.impactAsync !== 'function') return;
    return ExpoHaptics.impactAsync(style);
  });
}

export function hapticImpactLight(): void {
  hapticImpact(ExpoHaptics.ImpactFeedbackStyle.Light);
}

/** Soft impact with a Light fallback for devices/OS versions lacking Soft. */
export function hapticImpactSoft(): void {
  safeFire(async () => {
    if (!ExpoHaptics || typeof ExpoHaptics.impactAsync !== 'function') return;
    const soft = ExpoHaptics.ImpactFeedbackStyle?.Soft;
    if (soft !== undefined) {
      try {
        await ExpoHaptics.impactAsync(soft);
        return;
      } catch {
        // Fall through to a light pulse.
      }
    }
    await ExpoHaptics.impactAsync(ExpoHaptics.ImpactFeedbackStyle.Light);
  });
}

export function hapticImpactMedium(): void {
  hapticImpact(ExpoHaptics.ImpactFeedbackStyle.Medium);
}

export function hapticSelection(): void {
  safeFire(() => {
    if (!ExpoHaptics || typeof ExpoHaptics.selectionAsync !== 'function') return;
    return ExpoHaptics.selectionAsync();
  });
}

export function hapticNotification(type: NotificationType): void {
  safeFire(() => {
    if (!ExpoHaptics || typeof ExpoHaptics.notificationAsync !== 'function') return;
    return ExpoHaptics.notificationAsync(type);
  });
}

export function hapticNotificationSuccess(): void {
  hapticNotification(ExpoHaptics.NotificationFeedbackType.Success);
}

export function hapticNotificationWarning(): void {
  hapticNotification(ExpoHaptics.NotificationFeedbackType.Warning);
}

// Short aliases used by screens/tests.
export const impactLight = hapticImpactLight;
export const impactSoft = hapticImpactSoft;
export const selection = hapticSelection;
export const notificationSuccess = hapticNotificationSuccess;
