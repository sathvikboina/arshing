// Warm pass focused tests: haptics toggle safety, Shake-to-Play feedback,
// human-friendly timestamps, arrival batch haptics, and warm defaults.
import * as ExpoHaptics from 'expo-haptics';
import { __resetHapticsMock } from '../__mocks__/expo-haptics';
import { __resetSecureStore } from '../__mocks__/expo-secure-store';
import {
  hapticImpactLight,
  hapticImpactSoft,
  hapticNotificationSuccess,
  hapticSelection,
} from '../src/utils/haptics';
import { preferences, DEFAULT_PREFERENCES, normalizePreferences } from '../src/services/preferences';
import {
  createShakeToPlayGate,
  SHAKE_TOAST_MESSAGE,
  triggerShakeToPlay,
} from '../src/services/shakeToPlay';
import { ArrivalHapticBatcher } from '../src/services/arrivalFeedback';
import { formatFriendlyTimestamp } from '../src/utils/time';
import { resolveTheme } from '../src/theme/ThemeProvider';
import { BRAND } from '../src/branding/brand.config';

const mockedImpact = ExpoHaptics.impactAsync as jest.Mock;
const mockedNotification = ExpoHaptics.notificationAsync as jest.Mock;
const mockedSelection = ExpoHaptics.selectionAsync as jest.Mock;

const favoriteClip = {
  id: 'fav-1',
  is_favorite: 1 as const,
  is_clip_locked: 0 as const,
  played_count: 0,
  last_played_at: null,
  audio_state: 'present' as const,
};

afterEach(() => {
  jest.restoreAllMocks();
});

describe('Warm haptics wrapper', () => {
  beforeEach(() => {
    __resetSecureStore();
    __resetHapticsMock();
    preferences.__resetForTests();
  });

  test('defaults on and fires the expected styles', () => {
    expect(DEFAULT_PREFERENCES.hapticsEnabled).toBe(true);
    hapticImpactLight();
    hapticImpactSoft();
    hapticSelection();
    hapticNotificationSuccess();
    expect(mockedImpact).toHaveBeenCalledWith(ExpoHaptics.ImpactFeedbackStyle.Light);
    expect(mockedImpact).toHaveBeenCalledWith(ExpoHaptics.ImpactFeedbackStyle.Soft);
    expect(mockedSelection).toHaveBeenCalledTimes(1);
    expect(mockedNotification).toHaveBeenCalledWith(ExpoHaptics.NotificationFeedbackType.Success);
  });

  test('persisted toggle off suppresses every haptic call', async () => {
    await preferences.load();
    await preferences.update({ hapticsEnabled: false });
    hapticImpactLight();
    hapticImpactSoft();
    hapticSelection();
    hapticNotificationSuccess();
    expect(mockedImpact).not.toHaveBeenCalled();
    expect(mockedNotification).not.toHaveBeenCalled();
    expect(mockedSelection).not.toHaveBeenCalled();
  });

  test('soft impact falls back to Light when Soft fails', async () => {
    mockedImpact.mockImplementationOnce(async () => {
      throw new Error('unsupported');
    });
    hapticImpactSoft();
    await Promise.resolve();
    await Promise.resolve();
    expect(mockedImpact).toHaveBeenNthCalledWith(1, ExpoHaptics.ImpactFeedbackStyle.Soft);
    expect(mockedImpact).toHaveBeenNthCalledWith(2, ExpoHaptics.ImpactFeedbackStyle.Light);
  });

  test('swallows synchronous and rejected native errors', async () => {
    mockedImpact.mockImplementationOnce(() => {
      throw new Error('no vibrator');
    });
    expect(() => hapticImpactLight()).not.toThrow();
    mockedSelection.mockRejectedValueOnce(new Error('hardware gone'));
    expect(() => hapticSelection()).not.toThrow();
    await Promise.resolve();
    await Promise.resolve();
    expect(mockedSelection).toHaveBeenCalledTimes(1);
  });
});

describe('Shake-to-Play warm trigger', () => {
  const high = { x: 0, y: 0, z: 30 };
  const ready = { enabled: true, isForeground: true, isAppLocked: false, isCameraOpen: false };

  test('accepted shake fires one Light haptic and a 2.5 s toast with sender/time label', () => {
    const gate = createShakeToPlayGate({ now: () => 0 });
    const pulse = jest.fn();
    const toasts: Array<{ message: string; label: string }> = [];
    const pick = triggerShakeToPlay({
      gate,
      clips: [favoriteClip],
      ...high,
      context: ready,
      nowMs: 1_000,
      rng: () => 0,
      pulseLight: pulse,
      labelFor: (clip) => `Aarav · ${clip.audio_state}`,
      onToast: (toast) => toasts.push(toast),
    });
    expect(pick?.id).toBe('fav-1');
    expect(pulse).toHaveBeenCalledTimes(1);
    expect(toasts).toEqual([{ message: SHAKE_TOAST_MESSAGE, label: 'Aarav · present' }]);
    expect(SHAKE_TOAST_MESSAGE).toBe('Playing a favorite kiss');
  });

  test('background, app lock, disabled, camera open and cooldown stay silent', () => {
    const gate = createShakeToPlayGate({ now: () => 0 });
    const pulse = jest.fn();
    const onToast = jest.fn();
    const attempt = (context: typeof ready, nowMs: number) =>
      triggerShakeToPlay({
        gate,
        clips: [favoriteClip],
        ...high,
        context,
        nowMs,
        rng: () => 0,
        pulseLight: pulse,
        onToast,
      });

    expect(attempt({ ...ready, isForeground: false }, 10)).toBeNull();
    expect(attempt({ ...ready, isAppLocked: true }, 20)).toBeNull();
    expect(attempt({ ...ready, enabled: false }, 30)).toBeNull();
    expect(attempt({ ...ready, isCameraOpen: true }, 40)).toBeNull();
    expect(pulse).not.toHaveBeenCalled();
    expect(onToast).not.toHaveBeenCalled();

    expect(attempt(ready, 100)).not.toBeNull();
    expect(pulse).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledTimes(1);
    // Rejected inside cooldown: no extra feedback.
    expect(attempt(ready, 500)).toBeNull();
    expect(pulse).toHaveBeenCalledTimes(1);
    expect(onToast).toHaveBeenCalledTimes(1);
  });
});

describe('Arrival success haptic batching', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  test('one success pulse per arrival batch and none while backgrounded', () => {
    let foreground = true;
    const notify = jest.fn();
    const batcher = new ArrivalHapticBatcher({ isForeground: () => foreground, notify });
    batcher.notifyArrival();
    batcher.notifyArrival();
    batcher.notifyArrival();
    jest.advanceTimersByTime(500);
    expect(notify).toHaveBeenCalledTimes(1);

    foreground = false;
    batcher.notifyArrival();
    jest.advanceTimersByTime(500);
    expect(notify).toHaveBeenCalledTimes(1);
    batcher.dispose();
  });
});

describe('Friendly timestamps', () => {
  const now = new Date(2026, 11, 24, 23, 50, 0).getTime();

  test('renders Just now, Today with time, Yesterday, and short dates', () => {
    expect(formatFriendlyTimestamp(now - 20_000, now)).toBe('Just now');
    const today = formatFriendlyTimestamp(new Date(2026, 11, 24, 11, 42, 0).getTime(), now);
    expect(today).toMatch(/^Today, .*11:42/);
    const yesterday = new Date(2026, 11, 23, 9, 5, 0).getTime();
    expect(formatFriendlyTimestamp(yesterday, now)).toBe('Yesterday');
    const earlier = new Date(2026, 11, 20, 9, 5, 0).getTime();
    expect(formatFriendlyTimestamp(earlier, now)).toMatch(/Dec/);
    expect(formatFriendlyTimestamp(new Date(2025, 4, 1, 10, 0, 0).getTime(), now)).toMatch(/2025/);
  });
});

describe('Warm defaults and preserved dark-green toggle', () => {
  beforeEach(() => {
    __resetSecureStore();
    preferences.__resetForTests();
  });

  test('theme flags and default load Sunlit Rose Cream + Fraunces/Plus Jakarta', () => {
    expect(BRAND.features.sunlitRoseCreamTheme).toBe(true);
    expect(BRAND.features.customFonts).toBe(true);
    expect(DEFAULT_PREFERENCES.themeMode).toBe('sunlitRoseCream');
    expect(resolveTheme(DEFAULT_PREFERENCES, false)).toMatchObject({
      paletteName: 'sunlitRoseCream',
      bedsideDim: false,
      fonts: { heading: 'Fraunces', body: 'PlusJakartaSans' },
    });
  });

  test('explicit dark-green preference still resolves to darkGreen', async () => {
    await preferences.load();
    await preferences.update({ themeMode: 'darkGreen' });
    expect(normalizePreferences(await preferences.load()).themeMode).toBe('darkGreen');
    expect(resolveTheme(preferences.get(), false).paletteName).toBe('darkGreen');
  });
});
