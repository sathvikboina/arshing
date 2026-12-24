// Phase 2 foreground-only Shake-to-Play gate (ported from ShakeDetector.kt).
// Pure gate logic is sensor-free so tests cover cooldown/app-lock/background
// rules without native accelerometer modules.
import type { ClipRow } from '../types/models';
import { smartShuffle, type SmartShuffleOptions } from '../utils/smartShuffle';

export const SHAKE_COOLDOWN_MS = 4_000;
export const SHAKE_THRESHOLD_G = 2.45;
export const GRAVITY_EARTH = 9.80665;

export interface ShakeContext {
  enabled: boolean;
  isForeground: boolean;
  isAppLocked: boolean;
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
      if (!context.enabled || !context.isForeground || context.isAppLocked) return false;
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
