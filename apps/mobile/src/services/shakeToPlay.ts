// Phase 2 foreground-only Shake-to-Play gate (ported from ShakeDetector.kt).
// Pure gate logic is sensor-free so tests cover cooldown/app-lock/background
// rules without native accelerometer modules.
import type { ClipRow } from '../types/models';
import { hapticImpactLight } from '../utils/haptics';
import { smartShuffle, type SmartShuffleOptions } from '../utils/smartShuffle';

export const SHAKE_COOLDOWN_MS = 4_000;
export const SHAKE_THRESHOLD_G = 2.45;
export const GRAVITY_EARTH = 9.80665;

export interface ShakeContext {
  enabled: boolean;
  isForeground: boolean;
  isAppLocked: boolean;
  /** True while the Moments camera sheet is open (always excluded). */
  isCameraOpen?: boolean;
  /** True while the Orb is being dragged or a Kiss is recording. */
  isOrbBusy?: boolean;
}

export interface ShakeGateOptions {
  cooldownMs?: number;
  thresholdG?: number;
  now?: () => number;
}

export interface ShakeGate {
  /** Returns true only when this acceleration sample triggers Shake-to-Play. */
  handleAcceleration(
    x: number,
    y: number,
    z: number,
    context: ShakeContext,
    nowMs?: number
  ): boolean;
  reset(): void;
}

export function accelerationInG(x: number, y: number, z: number): number {
  if (![x, y, z].every((v) => typeof v === 'number' && Number.isFinite(v))) return 0;
  return Math.sqrt(x * x + y * y + z * z) / GRAVITY_EARTH;
}

export function createShakeToPlayGate(options: ShakeGateOptions = {}): ShakeGate {
  const cooldownMs = options.cooldownMs ?? SHAKE_COOLDOWN_MS;
  const thresholdG = options.thresholdG ?? SHAKE_THRESHOLD_G;
  const clock = options.now ?? (() => Date.now());
  let lastTriggerMs: number | null = null;

  return {
    handleAcceleration(x, y, z, context, nowMs) {
      if (
        !context.enabled ||
        !context.isForeground ||
        context.isAppLocked ||
        context.isCameraOpen ||
        context.isOrbBusy
      ) {
        return false;
      }
      if (accelerationInG(x, y, z) <= thresholdG) return false;
      const now = nowMs ?? clock();
      if (lastTriggerMs !== null && now - lastTriggerMs < cooldownMs) return false;
      lastTriggerMs = now;
      return true;
    },
    reset() {
      lastTriggerMs = null;
    },
  };
}

/**
 * Picks an unlocked favorite clip for Shake-to-Play using weighted smart
 * shuffle. Locked clips and non-present clips are excluded.
 */
export function pickShakeFavorite<T extends Pick<ClipRow, 'is_favorite' | 'is_clip_locked' | 'played_count' | 'last_played_at' | 'audio_state'>>(
  clips: readonly T[],
  options: SmartShuffleOptions = {}
): T | null {
  const candidates = clips.filter(
    (c) => c.is_favorite === 1 && c.is_clip_locked !== 1 && c.audio_state === 'present'
  );
  if (candidates.length === 0) return null;
  return smartShuffle(candidates, options)[0] ?? null;
}

export const SHAKE_TOAST_MS = 2_500;
export const SHAKE_TOAST_DURATION_MS = SHAKE_TOAST_MS;
export const SHAKE_TOAST_MESSAGE = 'Playing a favorite kiss';

export interface ShakeToastState {
  message: string;
  /** Sender + time-of-day context, e.g. "Aarav · Evening". */
  label: string;
}

export interface ShakeTriggerOptions<
  T extends Pick<
    ClipRow,
    'is_favorite' | 'is_clip_locked' | 'played_count' | 'last_played_at' | 'audio_state'
  >
> {
  gate: ShakeGate;
  clips: readonly T[];
  x: number;
  y: number;
  z: number;
  context: ShakeContext;
  nowMs?: number;
  rng?: () => number;
  /** Builds the quiet sender + time-of-day label for the floating pill. */
  labelFor?: (clip: T) => string;
  /** Injected for tests; defaults to the persisted-toggle-safe light pulse. */
  pulseLight?: () => void;
  onToast?: (toast: ShakeToastState) => void;
}

/**
 * Runs one accelerometer sample through the Phase 2 gate, picks a smart-shuffled
 * unlocked favorite, pulses a light haptic and emits the floating-pill toast
 * state only when foregrounded, unlocked, outside cooldown and camera-closed.
 */
export function triggerShakeToPlay<
  T extends Pick<
    ClipRow,
    'is_favorite' | 'is_clip_locked' | 'played_count' | 'last_played_at' | 'audio_state'
  >
>(options: ShakeTriggerOptions<T>): T | null {
  const triggered = options.gate.handleAcceleration(
    options.x,
    options.y,
    options.z,
    options.context,
    options.nowMs
  );
  if (!triggered) return null;
  const pick = pickShakeFavorite(options.clips, {
    now: options.nowMs,
    rng: options.rng,
  });
  if (!pick) return null;
  try {
    (options.pulseLight ?? hapticImpactLight)();
  } catch {
    // Haptics are decorative.
  }
  try {
    options.onToast?.({
      message: SHAKE_TOAST_MESSAGE,
      label: options.labelFor ? options.labelFor(pick) : '',
    });
  } catch {
    // UI feedback must not break playback.
  }
  return pick;
}
