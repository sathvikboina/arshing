// Phase 2 user playback preferences. Persisted in SecureStore (app-private,
// never in SQLite/manifest/backups) and normalized defensively on every read.
import * as SecureStore from 'expo-secure-store';
import { clampInt } from '../utils/keepsakeMeta';
import { SLEEP_TIMER_OPTIONS_MIN } from './sleepQueue';

export const PREFS_KEY = 'arsh_playback_prefs_v1';

export type ThemeMode = 'darkGreen' | 'sunlitRoseCream';
export type HomeStyle = 'classic' | 'orb';

export interface AppPreferences {
  themeMode: ThemeMode;
  shakeToPlayEnabled: boolean;
  appLocked: boolean;
  sleepPauseGapSec: number;
  sleepTimerMinutes: number;
  sleepFadeOut: boolean;
  bedsideDim: boolean;
  /** Phase 3.1 Moments: remember last mic mute choice for video capture. */
  cameraMuted: boolean;
  /** Warm haptics toggle (default on). */
  hapticsEnabled: boolean;
  /** Optional minimalist Orb Home canvas (default classic dashboard). */
  homeStyle: HomeStyle;
}

export const DEFAULT_PREFERENCES: AppPreferences = {
  // Warm Sunlit Rose Cream is the default; V1 dark green remains one tap away
  // in Settings and is preserved when explicitly chosen.
  themeMode: 'sunlitRoseCream',
  shakeToPlayEnabled: true,
  appLocked: false,
  sleepPauseGapSec: 2,
  sleepTimerMinutes: 30,
  sleepFadeOut: true,
  bedsideDim: false,
  cameraMuted: false,
  hapticsEnabled: true,
  homeStyle: 'classic',
};

export function normalizePreferences(raw: unknown): AppPreferences {
  const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const timer = clampInt(
    o.sleepTimerMinutes,
    0,
    180,
    DEFAULT_PREFERENCES.sleepTimerMinutes
  );
  return {
    themeMode: o.themeMode === 'darkGreen' ? 'darkGreen' : 'sunlitRoseCream',
    shakeToPlayEnabled:
      typeof o.shakeToPlayEnabled === 'boolean'
        ? o.shakeToPlayEnabled
        : DEFAULT_PREFERENCES.shakeToPlayEnabled,
    appLocked: typeof o.appLocked === 'boolean' ? o.appLocked : DEFAULT_PREFERENCES.appLocked,
    sleepPauseGapSec: clampInt(
      o.sleepPauseGapSec,
      1,
      30,
      DEFAULT_PREFERENCES.sleepPauseGapSec
    ),
    // Only allow offered timer values (0 = no timer, 1..180 custom otherwise clamped).
    sleepTimerMinutes:
      SLEEP_TIMER_OPTIONS_MIN.includes(timer as (typeof SLEEP_TIMER_OPTIONS_MIN)[number]) ||
      (timer >= 1 && timer <= 180)
        ? timer
        : DEFAULT_PREFERENCES.sleepTimerMinutes,
    sleepFadeOut:
      typeof o.sleepFadeOut === 'boolean' ? o.sleepFadeOut : DEFAULT_PREFERENCES.sleepFadeOut,
    bedsideDim:
      typeof o.bedsideDim === 'boolean' ? o.bedsideDim : DEFAULT_PREFERENCES.bedsideDim,
    cameraMuted:
      typeof o.cameraMuted === 'boolean' ? o.cameraMuted : DEFAULT_PREFERENCES.cameraMuted,
    hapticsEnabled:
      typeof o.hapticsEnabled === 'boolean'
        ? o.hapticsEnabled
        : DEFAULT_PREFERENCES.hapticsEnabled,
    homeStyle: o.homeStyle === 'orb' ? 'orb' : 'classic',
  };
}

type Listener = (prefs: AppPreferences) => void;

class PreferencesStore {
  private state: AppPreferences = { ...DEFAULT_PREFERENCES };
  private loaded = false;
  private loading: Promise<AppPreferences> | null = null;
  private listeners = new Set<Listener>();

  get(): AppPreferences {
    return { ...this.state };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async load(): Promise<AppPreferences> {
    if (this.loaded) return this.get();
    if (!this.loading) {
      this.loading = (async () => {
        try {
          const raw = await SecureStore.getItemAsync(PREFS_KEY);
          if (raw) this.state = normalizePreferences(JSON.parse(raw));
        } catch {
          // Corrupt/unavailable store falls back to defaults.
        }
        this.loaded = true;
        this.loading = null;
        this.emit();
        return this.get();
      })();
    }
    return this.loading;
  }

  async update(patch: Partial<AppPreferences>): Promise<AppPreferences> {
    if (!this.loaded) await this.load();
    this.state = normalizePreferences({ ...this.state, ...patch });
    try {
      await SecureStore.setItemAsync(PREFS_KEY, JSON.stringify(this.state));
    } catch {
      // Keep in-memory settings for this session even if storage fails.
    }
    this.emit();
    return this.get();
  }

  private emit(): void {
    const snap = this.get();
    for (const l of this.listeners) l(snap);
  }

  /** Test helper: reset in-memory state (does not clear SecureStore). */
  __resetForTests(): void {
    this.state = { ...DEFAULT_PREFERENCES };
    this.loaded = false;
    this.loading = null;
    this.listeners.clear();
  }
}

export const preferences = new PreferencesStore();
