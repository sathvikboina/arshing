// Phase 2 Sleep Audio Queue engine (ported from SleepAudioPlayer.kt).
// Owns weighted-shuffle queue looping with a configurable breathing pause gap,
// optional sleep timer and a gentle 30 s fade-out. Playback is injected by the
// caller so this state machine is fully testable with fake timers.
import type { PlayableClip } from './audio';
import { clampInt } from '../utils/keepsakeMeta';
import { smartShuffle, type SmartShuffleOptions } from '../utils/smartShuffle';

export const MIN_PAUSE_GAP_SEC = 1;
export const MAX_PAUSE_GAP_SEC = 30;
export const DEFAULT_PAUSE_GAP_SEC = 2;
export const SLEEP_FADE_MS = 30_000;
export const SLEEP_TIMER_OPTIONS_MIN = [0, 15, 30, 45, 60] as const;
export const MAX_SLEEP_TIMER_MIN = 180;

export interface SleepQueueSettings {
  pauseGapSec: number;
  timerMinutes: number;
  fadeOut: boolean;
  bedsideDim: boolean;
}

export interface SleepQueueCallbacks {
  onPlay?: (clip: PlayableClip) => void;
  onTrackChange?: (clipId: string | null) => void;
  onVolumeChange?: (volume: number) => void;
  onStop?: () => void;
}

export interface SleepQueueSnapshot {
  active: boolean;
  currentId: string | null;
  pauseGapSec: number;
  timerMinutes: number;
  fadeOut: boolean;
  bedsideDim: boolean;
  remainingMs: number | null;
  volume: number;
}

export function normalizeSleepSettings(
  input: Partial<SleepQueueSettings> = {}
): SleepQueueSettings {
  return {
    pauseGapSec: clampInt(input.pauseGapSec, MIN_PAUSE_GAP_SEC, MAX_PAUSE_GAP_SEC, DEFAULT_PAUSE_GAP_SEC),
    timerMinutes: clampInt(input.timerMinutes, 0, MAX_SLEEP_TIMER_MIN, 30),
    fadeOut: input.fadeOut ?? true,
    bedsideDim: input.bedsideDim ?? false,
  };
}

/** Gentle exponential fade: 1.0 until the final 30 s, then (remaining/30)^2. */
export function sleepFadeVolume(remainingMs: number, fadeMs: number = SLEEP_FADE_MS): number {
  if (remainingMs <= 0) return 0;
  if (fadeMs <= 0 || remainingMs >= fadeMs) return 1;
  const ratio = Math.max(0, Math.min(1, remainingMs / fadeMs));
  return ratio * ratio;
}

export interface SleepQueueOptions {
  /** Timer functions are injectable for deterministic unit tests. */
  setTimeoutFn?: typeof setTimeout;
  clearTimeoutFn?: typeof clearTimeout;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  clock?: () => number;
  rng?: () => number;
}

function shuffleClips(
  clips: readonly PlayableClip[],
  options: SmartShuffleOptions
): PlayableClip[] {
  const wrapped = clips.map((clip) => ({
    clip,
    is_favorite: clip.is_favorite ?? 0,
    played_count: clip.played_count ?? 0,
    last_played_at: clip.last_played_at ?? null,
  }));
  return smartShuffle(wrapped, options).map((w) => w.clip);
}

export class SleepQueueEngine {
  private queue: PlayableClip[] = [];
  private index = -1;
  private settings: SleepQueueSettings = normalizeSleepSettings();
  private callbacks: SleepQueueCallbacks = {};
  private active = false;
  private deadline: number | null = null;
  private gapTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private volume = 1;
  private readonly setTimeoutFn: typeof setTimeout;
  private readonly clearTimeoutFn: typeof clearTimeout;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;
  private readonly clock: () => number;
  private readonly rng?: () => number;

  constructor(options: SleepQueueOptions = {}) {
    this.setTimeoutFn = options.setTimeoutFn ?? setTimeout;
    this.clearTimeoutFn = options.clearTimeoutFn ?? clearTimeout;
    this.setIntervalFn = options.setIntervalFn ?? setInterval;
    this.clearIntervalFn = options.clearIntervalFn ?? clearInterval;
    this.clock = options.clock ?? (() => Date.now());
    this.rng = options.rng;
  }

  private now(): number {
    return this.clock();
  }

  private shuffle(clips: readonly PlayableClip[]): PlayableClip[] {
    return shuffleClips(clips, { now: this.now(), rng: this.rng });
  }

  get isActive(): boolean {
    return this.active;
  }

  get currentClipId(): string | null {
    return this.active ? (this.queue[this.index]?.id ?? null) : null;
  }

  get currentVolume(): number {
    return this.volume;
  }

  getSnapshot(): SleepQueueSnapshot {
    const remainingMs = this.deadline === null ? null : Math.max(0, this.deadline - this.now());
    return {
      active: this.active,
      currentId: this.currentClipId,
      pauseGapSec: this.settings.pauseGapSec,
      timerMinutes: this.settings.timerMinutes,
      fadeOut: this.settings.fadeOut,
      bedsideDim: this.settings.bedsideDim,
      remainingMs,
      volume: this.volume,
    };
  }

  start(
    clips: readonly PlayableClip[],
    settings: Partial<SleepQueueSettings>,
    callbacks: SleepQueueCallbacks = {}
  ): boolean {
    this.stop();
    if (clips.length === 0) return false;
    this.settings = normalizeSleepSettings(settings);
    this.callbacks = callbacks;
    this.queue = this.shuffle(clips);
    this.index = 0;
    this.active = true;
    this.deadline =
      this.settings.timerMinutes > 0
        ? this.now() + this.settings.timerMinutes * 60_000
        : null;
    this.volume = 1;
    this.callbacks.onVolumeChange?.(1);
    this.startTicker();
    this.playCurrent();
    return true;
  }

  /** Call when the currently playing clip finishes naturally. */
  notifyTrackFinished(clipId?: string): void {
    if (!this.active) return;
    const current = this.queue[this.index];
    if (!current) return;
    if (clipId && clipId !== current.id) return;
    if (this.gapTimer !== null) return;
    const gapMs = this.settings.pauseGapSec * 1000;
    this.gapTimer = this.setTimeoutFn(() => {
      this.gapTimer = null;
      if (!this.active) return;
      this.advance();
    }, gapMs);
  }

  private advance(): void {
    if (this.queue.length === 0) return;
    const nextIndex = this.index + 1;
    if (nextIndex >= this.queue.length) {
      // Reference behavior: reshuffle a fresh pass at the end of the queue.
      this.queue = this.shuffle(this.queue);
      this.index = 0;
    } else {
      this.index = nextIndex;
    }
    this.playCurrent();
  }

  private playCurrent(): void {
    const clip = this.queue[this.index];
    if (!clip) return;
    this.callbacks.onTrackChange?.(clip.id);
    this.callbacks.onPlay?.(clip);
  }

  private startTicker(): void {
    this.tickTimer = this.setIntervalFn(() => this.tick(), 1000);
  }

  private tick(): void {
    if (!this.active) return;
    if (this.deadline === null) return;
    const remaining = this.deadline - this.now();
    if (remaining <= 0) {
      this.volume = 0;
      this.callbacks.onVolumeChange?.(0);
      this.stop();
      return;
    }
    const nextVolume = this.settings.fadeOut ? sleepFadeVolume(remaining) : 1;
    if (nextVolume !== this.volume) {
      this.volume = nextVolume;
      this.callbacks.onVolumeChange?.(nextVolume);
    }
  }

  stop(): void {
    if (this.gapTimer !== null) {
      this.clearTimeoutFn(this.gapTimer);
      this.gapTimer = null;
    }
    if (this.tickTimer !== null) {
      this.clearIntervalFn(this.tickTimer);
      this.tickTimer = null;
    }
    const wasActive = this.active;
    this.active = false;
    this.queue = [];
    this.index = -1;
    this.deadline = null;
    this.volume = 1;
    if (wasActive) {
      this.callbacks.onTrackChange?.(null);
      this.callbacks.onStop?.();
    }
  }
}
