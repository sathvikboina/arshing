// Phase 2 keepsake UX unit tests: metadata, weighted shuffle, shake gate,
// Sleep Audio Queue engine and persisted playback preferences.
import {
  autoTimeOfDayTag,
  clampInt,
  MOOD_TAG_META,
  normalizeMoodTag,
  normalizeTimeOfDayTag,
  timeOfDayFromLegacyContextTag,
} from '../src/utils/keepsakeMeta';
import {
  FAVORITE_WEIGHT,
  shuffleWeight,
  smartShuffle,
  STALE_UNPLAYED_MS,
  UNPLAYED_WEIGHT,
} from '../src/utils/smartShuffle';
import {
  accelerationInG,
  createShakeToPlayGate,
  pickShakeFavorite,
  SHAKE_COOLDOWN_MS,
} from '../src/services/shakeToPlay';
import {
  SleepQueueEngine,
  sleepFadeVolume,
  SLEEP_FADE_MS,
  normalizeSleepSettings,
  SLEEP_TIMER_OPTIONS_MIN,
} from '../src/services/sleepQueue';
import {
  DEFAULT_PREFERENCES,
  normalizePreferences,
  preferences,
  PREFS_KEY,
} from '../src/services/preferences';
import { contextTagForTime } from '../src/services/audio';
import { __resetSecureStore, getItemAsync } from '../__mocks__/expo-secure-store';
import { __players, __resetAudioMock } from '../__mocks__/expo-audio';
import { MOOD_TAGS, TIME_OF_DAY_TAGS } from '../src/types/models';
import { PlaybackController, type PlayableClip } from '../src/services/audio';
import { resolveTheme } from '../src/theme/ThemeProvider';
import {
  bedsideDimPalette,
  darkGreenPalette,
  fontFamilies,
  sunlitRoseCreamPalette,
} from '../src/theme/tokens';
import { BRAND } from '../src/branding/brand.config';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';

function atHour(hour: number): number {
  return new Date(2026, 0, 15, hour, 30, 0, 0).getTime();
}

describe('Phase 2 keepsake metadata', () => {
  test('mood tags match the six reference values and defaults', () => {
    expect(MOOD_TAGS).toEqual([
      'GOODNIGHT',
      'BIG_KISS',
      'MISS_YOU',
      'GIGGLES',
      'MORNING',
      'FOREVER',
    ]);
    expect(MOOD_TAG_META.BIG_KISS).toEqual({ label: 'Big Kiss', emoji: '💋' });
    expect(normalizeMoodTag('MISS_YOU')).toBe('MISS_YOU');
    expect(normalizeMoodTag('nope')).toBe('BIG_KISS');
    expect(normalizeMoodTag(undefined)).toBe('BIG_KISS');
  });

  test('autoTimeOfDayTag uses 5-11 / 12-16 / 17-20 / else boundaries', () => {
    expect(TIME_OF_DAY_TAGS).toEqual(['Morning', 'Afternoon', 'Evening', 'Late Night']);
    expect(autoTimeOfDayTag(atHour(4))).toBe('Late Night');
    expect(autoTimeOfDayTag(atHour(5))).toBe('Morning');
    expect(autoTimeOfDayTag(atHour(11))).toBe('Morning');
    expect(autoTimeOfDayTag(atHour(12))).toBe('Afternoon');
    expect(autoTimeOfDayTag(atHour(16))).toBe('Afternoon');
    expect(autoTimeOfDayTag(atHour(17))).toBe('Evening');
    expect(autoTimeOfDayTag(atHour(20))).toBe('Evening');
    expect(autoTimeOfDayTag(atHour(21))).toBe('Late Night');
    expect(autoTimeOfDayTag(atHour(0))).toBe('Late Night');
    expect(contextTagForTime(new Date(atHour(21)))).toBe('Late Night');
    expect(timeOfDayFromLegacyContextTag('Night')).toBe('Late Night');
    expect(timeOfDayFromLegacyContextTag('Evening')).toBe('Evening');
    expect(normalizeTimeOfDayTag('bogus', atHour(9))).toBe('Morning');
  });

  test('clampInt clamps and falls back safely', () => {
    expect(clampInt(5.9, 1, 10, 3)).toBe(5);
    expect(clampInt(0, 1, 10, 3)).toBe(1);
    expect(clampInt(99, 1, 10, 3)).toBe(10);
    expect(clampInt(undefined, 1, 10, 3)).toBe(3);
    expect(clampInt(NaN, 1, 10, 3)).toBe(3);
    expect(clampInt('4', 1, 10, 3)).toBe(3);
  });
});

describe('Phase 2 weighted smart shuffle', () => {
  const now = 1_700_000_000_000;
  const base = { is_favorite: 0 as const, played_count: 1, last_played_at: now - 1_000 };

  test('applies base/favorite/unplayed/stale weights exactly', () => {
    expect(shuffleWeight(base, now)).toBe(1);
    expect(shuffleWeight({ ...base, is_favorite: 1 }, now)).toBe(1 + FAVORITE_WEIGHT);
    expect(shuffleWeight({ ...base, played_count: 0, last_played_at: null }, now)).toBe(
      1 + UNPLAYED_WEIGHT
    );
    expect(
      shuffleWeight({ ...base, played_count: 1, last_played_at: now - STALE_UNPLAYED_MS }, now)
    ).toBe(3);
    expect(
      shuffleWeight(
        { ...base, is_favorite: 1, played_count: 0, last_played_at: null },
        now
      )
    ).toBe(1 + FAVORITE_WEIGHT + UNPLAYED_WEIGHT);
    // Stale bonus only applies when last_played_at is known.
    expect(shuffleWeight({ ...base, last_played_at: null }, now)).toBe(1);
  });

  test('returns every item exactly once (without replacement)', () => {
    const items = [
      { id: 'new', ...base, is_favorite: 0 as const, played_count: 0, last_played_at: null },
      { id: 'fav', ...base, is_favorite: 1 as const },
      { id: 'stale', ...base, played_count: 2, last_played_at: now - STALE_UNPLAYED_MS * 2 },
      { id: 'fresh', ...base },
    ];
    const out = smartShuffle(items, { now, rng: () => 0.42 });
    expect(out).toHaveLength(4);
    expect(new Set(out.map((i) => i.id))).toEqual(new Set(['new', 'fav', 'stale', 'fresh']));
    // rng=0 always chooses the first remaining item, preserving input order.
    expect(smartShuffle(items, { now, rng: () => 0 }).map((i) => i.id)).toEqual([
      'new',
      'fav',
      'stale',
      'fresh',
    ]);
    expect(smartShuffle([], { now })).toEqual([]);
    expect(smartShuffle([items[0]], { now, rng: () => 0.9 })).toEqual([items[0]]);
  });

  test('weighting favors a favorite/unplayed over a played clip at the margin', () => {
    const heavy = { id: 'heavy', ...base, is_favorite: 1 as const, played_count: 0, last_played_at: null }; // weight 7
    const light = { id: 'light', ...base }; // weight 1
    // Total 8: roll 6 picks heavy; roll 7 picks light.
    expect(smartShuffle([heavy, light], { now, rng: () => 6.5 / 8 }).map((i) => i.id)).toEqual([
      'heavy',
      'light',
    ]);
    expect(smartShuffle([heavy, light], { now, rng: () => 7.5 / 8 }).map((i) => i.id)[0]).toBe(
      'light'
    );
  });
});

describe('Phase 2 foreground-only shake-to-play gate', () => {
  const gateCtx = { enabled: true, isForeground: true, isAppLocked: false };
  const high = { x: 0, y: 0, z: 30 }; // > 2.45 g
  const low = { x: 0, y: 0, z: 9.8 };

  test('threshold math is in g-force', () => {
    expect(accelerationInG(0, 0, 9.80665)).toBeCloseTo(1, 3);
    expect(accelerationInG(0, 0, 30)).toBeGreaterThan(2.45);
    expect(accelerationInG(NaN, 0, 0)).toBe(0);
  });

  test('ignores background, app lock, disabled flag and quiet samples', () => {
    const gate = createShakeToPlayGate({ now: () => 0 });
    expect(gate.handleAcceleration(high.x, high.y, high.z, { ...gateCtx, enabled: false }, 0)).toBe(
      false
    );
    expect(
      gate.handleAcceleration(high.x, high.y, high.z, { ...gateCtx, isForeground: false }, 0)
    ).toBe(false);
    expect(
      gate.handleAcceleration(high.x, high.y, high.z, { ...gateCtx, isAppLocked: true }, 0)
    ).toBe(false);
    expect(gate.handleAcceleration(low.x, low.y, low.z, gateCtx, 0)).toBe(false);
    // None of those blocked samples consumed the cooldown.
    expect(gate.handleAcceleration(high.x, high.y, high.z, gateCtx, 100)).toBe(true);
  });

  test('enforces cooldown and resets cleanly', () => {
    const gate = createShakeToPlayGate({ now: () => 0 });
    expect(gate.handleAcceleration(high.x, high.y, high.z, gateCtx, 1_000)).toBe(true);
    expect(
      gate.handleAcceleration(high.x, high.y, high.z, gateCtx, 1_000 + SHAKE_COOLDOWN_MS - 1)
    ).toBe(false);
    expect(
      gate.handleAcceleration(high.x, high.y, high.z, gateCtx, 1_000 + SHAKE_COOLDOWN_MS)
    ).toBe(true);
    gate.reset();
    expect(gate.handleAcceleration(high.x, high.y, high.z, gateCtx, 1_100)).toBe(true);
  });

  test('picks only latest unlocked playable favorites', () => {
    const base = {
      played_count: 0,
      last_played_at: null,
      audio_state: 'present' as const,
    };
    const clips = [
      { id: 'locked', ...base, is_favorite: 1 as const, is_clip_locked: 1 as const },
      { id: 'notfav', ...base, is_favorite: 0 as const, is_clip_locked: 0 as const },
      { id: 'missing', ...base, audio_state: 'missing' as const, is_favorite: 1 as const, is_clip_locked: 0 as const },
      { id: 'ok', ...base, is_favorite: 1 as const, is_clip_locked: 0 as const },
    ];
    expect(pickShakeFavorite(clips, { rng: () => 0 })?.id).toBe('ok');
    expect(pickShakeFavorite(clips.slice(0, 3), { rng: () => 0 })).toBeNull();
  });
});

describe('Phase 2 Sleep Audio Queue', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test('settings clamp pause gap + timer and fade math is gentle exponential', () => {
    expect(normalizeSleepSettings({ pauseGapSec: 0, timerMinutes: 999, fadeOut: false })).toEqual({
      pauseGapSec: 1,
      timerMinutes: 180,
      fadeOut: false,
      bedsideDim: false,
    });
    expect(normalizeSleepSettings({ pauseGapSec: 99, timerMinutes: -5 })).toMatchObject({
      pauseGapSec: 30,
      timerMinutes: 0,
    });
    expect(SLEEP_TIMER_OPTIONS_MIN).toEqual([0, 15, 30, 45, 60]);
    expect(sleepFadeVolume(SLEEP_FADE_MS + 1)).toBe(1);
    expect(sleepFadeVolume(SLEEP_FADE_MS)).toBe(1);
    expect(sleepFadeVolume(15_000)).toBeCloseTo(0.25, 5);
    expect(sleepFadeVolume(0)).toBe(0);
    expect(sleepFadeVolume(10_000, 0)).toBe(1);
  });

  test('loops shuffled clips with configurable pause gap and fade/timer stop', () => {
    jest.useFakeTimers();
    jest.setSystemTime(0);
    const played: string[] = [];
    const volumes: number[] = [];
    const stopped = jest.fn();
    const engine = new SleepQueueEngine({ rng: () => 0 });
    const clips: PlayableClip[] = [
      { id: 'a', uri: 'file:///a.m4a' },
      { id: 'b', uri: 'file:///b.m4a' },
    ];
    const started = engine.start(
      clips,
      { pauseGapSec: 3, timerMinutes: 1, fadeOut: true, bedsideDim: true },
      {
        onPlay: (clip) => played.push(clip.id),
        onVolumeChange: (v) => volumes.push(v),
        onStop: stopped,
      }
    );
    expect(started).toBe(true);
    expect(played).toEqual(['a']);
    expect(engine.currentClipId).toBe('a');
    expect(engine.getSnapshot().bedsideDim).toBe(true);

    engine.notifyTrackFinished('a');
    jest.advanceTimersByTime(2_999);
    expect(played).toEqual(['a']);
    jest.advanceTimersByTime(1);
    expect(played).toEqual(['a', 'b']);
    // Wrong clip id cannot finish the current track.
    engine.notifyTrackFinished('a');
    jest.advanceTimersByTime(3_000);
    expect(played).toEqual(['a', 'b']);
    engine.notifyTrackFinished('b');
    jest.advanceTimersByTime(3_000);
    // Queue wraps and reshuffles; deterministic rng keeps order.
    expect(played).toEqual(['a', 'b', 'a']);

    // Now at 9 s elapsed; move to 45 s elapsed -> 15 s remaining -> volume 0.25.
    jest.advanceTimersByTime(36_000);
    expect(engine.isActive).toBe(true);
    expect(engine.currentVolume).toBeCloseTo(0.25, 2);
    expect(volumes[volumes.length - 1]).toBeCloseTo(0.25, 2);
    // Remaining 15 s reaches deadline -> fade hits 0 and engine stops.
    jest.advanceTimersByTime(15_000);
    expect(engine.isActive).toBe(false);
    expect(engine.currentClipId).toBeNull();
    expect(stopped).toHaveBeenCalledTimes(1);
  });

  test('rejects empty queues and can stop manually (idempotent)', () => {
    jest.useFakeTimers();
    const engine = new SleepQueueEngine();
    const onStop = jest.fn();
    expect(engine.start([], {}, { onStop })).toBe(false);
    expect(engine.isActive).toBe(false);
    engine.start([{ id: 'x', uri: 'file:///x.m4a' }], { timerMinutes: 0 }, { onStop });
    expect(engine.getSnapshot().remainingMs).toBeNull();
    engine.stop();
    engine.stop();
    expect(onStop).toHaveBeenCalledTimes(1);
  });
});

describe('Phase 2 playback preferences', () => {
  beforeEach(() => {
    __resetSecureStore();
    preferences.__resetForTests();
  });

  test('normalizes untrusted persisted values with safe defaults', () => {
    expect(normalizePreferences(null)).toEqual(DEFAULT_PREFERENCES);
    expect(
      normalizePreferences({
        themeMode: 'sunlitRoseCream',
        appLocked: true,
        sleepPauseGapSec: 99,
        sleepTimerMinutes: 45,
        sleepFadeOut: false,
        bedsideDim: true,
        shakeToPlayEnabled: false,
      })
    ).toEqual({
      themeMode: 'sunlitRoseCream',
      shakeToPlayEnabled: false,
      appLocked: true,
      sleepPauseGapSec: 30,
      sleepTimerMinutes: 45,
      sleepFadeOut: false,
      bedsideDim: true,
      cameraMuted: false,
      hapticsEnabled: true,
      homeStyle: 'classic',
    });
    // Warm Sunlit Rose Cream is the fallback default while explicit dark-green
    // selection from Settings remains intact.
    expect(normalizePreferences({ themeMode: 'bogus', sleepTimerMinutes: 7 }).themeMode).toBe(
      'sunlitRoseCream'
    );
    expect(normalizePreferences({ themeMode: 'darkGreen' }).themeMode).toBe('darkGreen');
  });

  test('persists updates and reloads from SecureStore', async () => {
    await preferences.load();
    expect(preferences.get()).toEqual(DEFAULT_PREFERENCES);
    await preferences.update({ appLocked: true, sleepPauseGapSec: 5, bedsideDim: true });
    expect(preferences.get().appLocked).toBe(true);
    expect(preferences.get().sleepPauseGapSec).toBe(5);
    const raw = await getItemAsync(PREFS_KEY);
    expect(raw).not.toBeNull();
    preferences.__resetForTests();
    const loaded = await preferences.load();
    expect(loaded).toMatchObject({ appLocked: true, sleepPauseGapSec: 5, bedsideDim: true });
  });
});

describe('Phase 2 theme, fonts and playback controller integration', () => {
  test('palettes match the reference Sunlit Rose Cream and Bedside Dim values', () => {
    expect(sunlitRoseCreamPalette).toMatchObject({
      bg: '#FFF8F5',
      surface: '#FFFFFF',
      accent: '#C43D60',
      danger: '#B83B3B',
      warning: '#E5B254',
      blushSurface: '#FDECE6',
      textPrimary: '#3B2329',
      textSecondary: '#7D5B63',
    });
    expect(sunlitRoseCreamPalette.accentSoft).toBe('rgba(196, 61, 96, 0.12)');
    expect(bedsideDimPalette.bg).toBe('#2D1C22');
    expect(bedsideDimPalette.accent).toBe('#F2B880');
    expect(darkGreenPalette.bg).toBe('#121114');
    expect(fontFamilies).toEqual({ heading: 'Fraunces', body: 'PlusJakartaSans' });
    expect(BRAND.features).toEqual({
      keepsakeV11: true,
      sunlitRoseCreamTheme: true,
      customFonts: true,
      mediaVault: true,
      photoInstants: false,
    });
  });

  test('resolveTheme applies Sunlit Rose Cream and Bedside Dim only when active', () => {
    expect(resolveTheme({ themeMode: 'sunlitRoseCream', bedsideDim: false }, false)).toMatchObject({
      paletteName: 'sunlitRoseCream',
      bedsideDim: false,
      colors: sunlitRoseCreamPalette,
    });
    expect(resolveTheme({ themeMode: 'darkGreen', bedsideDim: false }, false)).toMatchObject({
      paletteName: 'darkGreen',
      colors: darkGreenPalette,
    });
    // Bedside Dim only overrides while a Sleep Audio session is active.
    expect(resolveTheme({ themeMode: 'sunlitRoseCream', bedsideDim: true }, false)).toMatchObject({
      paletteName: 'sunlitRoseCream',
      bedsideDim: false,
    });
    expect(resolveTheme({ themeMode: 'sunlitRoseCream', bedsideDim: true }, true)).toMatchObject({
      paletteName: 'bedsideDim',
      bedsideDim: true,
      colors: bedsideDimPalette,
    });
  });

  test('bundled font assets exist as valid TrueType files', () => {
    const root = process.cwd();
    for (const name of ['fraunces.ttf', 'plus_jakarta_sans.ttf']) {
      const bytes = nodeFs.readFileSync(nodePath.join(root, 'assets', 'fonts', name));
      expect(bytes.length).toBeGreaterThan(10_000);
      expect(bytes.readUInt32BE(0)).toBe(0x00010000);
      const numTables = bytes.readUInt16BE(4);
      expect(numTables).toBeGreaterThanOrEqual(10);
      for (let i = 0; i < numTables; i += 1) {
        const o = 12 + i * 16;
        const offset = bytes.readUInt32BE(o + 8);
        const length = bytes.readUInt32BE(o + 12);
        expect(offset + length).toBeLessThanOrEqual(bytes.length);
      }
    }
  });

  test('PlaybackController sleep clip applies initial/live volume and reports finish', async () => {
    __resetAudioMock();
    jest.useFakeTimers();
    const controller = new PlaybackController();
    const onFinish = jest.fn();
    const onTrackChange = jest.fn();
    await controller.playSleepClip(
      { id: 'clip-1', uri: 'file:///vault/clip-1.m4a' },
      { initialVolume: 0.5, onFinish, onTrackChange }
    );
    expect(__players).toHaveLength(1);
    const player = __players[0];
    expect(player.volume).toBe(0.5);
    expect(player.__playCalls).toBe(1);
    expect(onTrackChange).toHaveBeenCalledWith('clip-1');
    expect(controller.playingId).toBe('clip-1');

    controller.setVolume(0.25);
    expect(player.volume).toBe(0.25);
    controller.setVolume(5);
    expect(player.volume).toBe(1);
    controller.setVolume(-5);
    expect(player.volume).toBe(0);

    player.__emitStatus({ didJustFinish: false });
    expect(onFinish).not.toHaveBeenCalled();
    player.__emitStatus({ didJustFinish: true });
    expect(onFinish).toHaveBeenCalledTimes(1);
    expect(player.__pauseCalls).toBe(1);
    expect(player.__removeCalls).toBe(1);
    expect(controller.playingId).toBeNull();
    jest.useRealTimers();
  });
});
