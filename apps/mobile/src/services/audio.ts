// Audio recording + playback (spec §4, §7). Pure helpers stay importable in
// tests; expo-audio is only touched by the PlaybackController / HomeScreen.
import {
  AudioQuality,
  IOSOutputFormat,
  createAudioPlayer,
  type AudioPlayer,
  type RecordingOptions,
} from 'expo-audio';
import {
  MAX_AUDIO_FILE_BYTES,
  MAX_CONTEXT_TAG_CHARS,
  MAX_DURATION_MS,
  MAX_MEMORY_NOTE_CHARS,
  MIN_DURATION_MS,
  type ClipRow,
  type MoodTag,
  type TimeOfDayTag,
} from '../types/models';
import type { ArshDbApi } from '../storage/db';
import type { FileStore } from '../storage/fs';
import { randomUuidV4, sha256Hex } from '../utils/crypto';
import { autoTimeOfDayTag } from '../utils/keepsakeMeta';
import type { TransferEngine } from './transfer';

/** 3–8s soft target; hard UI cap 8,000 ms; wire cap 8,500 ms. */
export const SOFT_MIN_RECORD_MS = 3_000;
export const SOFT_MAX_RECORD_MS = 8_000;
export const UI_MAX_RECORD_MS = 8_000;

// Phase 3.1 Moments: while a video is recording, any active voice/sleep
// playback must be paused first. VaultScreen registers its stop handler here.
type PlaybackInterrupt = () => void | Promise<void>;
const playbackInterrupts = new Set<PlaybackInterrupt>();

export function registerPlaybackInterrupt(handler: PlaybackInterrupt): () => void {
  playbackInterrupts.add(handler);
  return () => playbackInterrupts.delete(handler);
}

export async function pauseActivePlaybackForRecording(): Promise<void> {
  for (const handler of [...playbackInterrupts]) {
    try {
      await handler();
    } catch {
      // Interruption is best-effort; recording must still be able to start.
    }
  }
}

/** AAC-LC ~64 kbps mono .m4a. 8.5s * 64 kbps = ~68 KB, far below 256 KB cap. */
export const RECORDING_OPTIONS: RecordingOptions = {
  isMeteringEnabled: true,
  extension: '.m4a',
  sampleRate: 44_100,
  numberOfChannels: 1,
  bitRate: 64_000,
  android: {
    extension: '.m4a',
    outputFormat: 'mpeg4',
    audioEncoder: 'aac',
    maxFileSize: MAX_AUDIO_FILE_BYTES,
  },
  ios: {
    extension: '.m4a',
    outputFormat: IOSOutputFormat.MPEG4AAC,
    audioQuality: AudioQuality.MEDIUM,
    sampleRate: 44_100,
    numberOfChannels: 1,
    bitRate: 64_000,
    linearPCMBitDepth: 16,
    linearPCMIsBigEndian: false,
    linearPCMIsFloat: false,
  },
  web: {
    mimeType: 'audio/mp4',
    bitsPerSecond: 64_000,
  },
} as RecordingOptions;

/** Automatic time-of-day context tag (never user-authored; Phase 2 labels). */
export function contextTagForTime(date: Date): TimeOfDayTag {
  return autoTimeOfDayTag(date.getTime()).slice(0, MAX_CONTEXT_TAG_CHARS) as TimeOfDayTag;
}

export function sanitizeMemoryNote(note: string | null | undefined): string | null {
  if (typeof note !== 'string') return null;
  const trimmed = note.replace(/\s+/g, ' ').trim();
  if (!trimmed) return null;
  return trimmed.slice(0, MAX_MEMORY_NOTE_CHARS);
}

export interface FinalizeRecordingInput {
  bytes: Uint8Array;
  durationMs: number;
  memoryNote?: string | null;
  moodTag?: MoodTag;
}

export interface FinalizeRecordingDeps {
  fs: FileStore;
  db: ArshDbApi;
  transfer: TransferEngine;
  pushNudge?: () => Promise<unknown>;
  now?: () => number;
}

/**
 * Commits a finished recording: UUIDv4 id, SHA-256, single write to vault,
 * queued sent/present SQLite row (+manifest_gen bump), then pumps outbound.
 * Returns null when hard bounds are violated (clip discarded, no file left).
 */
export async function finalizeRecordedClip(
  deps: FinalizeRecordingDeps,
  input: FinalizeRecordingInput
): Promise<ClipRow | null> {
  const durationMs = Math.round(input.durationMs);
  if (
    !Number.isFinite(durationMs) ||
    durationMs < MIN_DURATION_MS ||
    durationMs > MAX_DURATION_MS
  ) {
    return null;
  }
  if (input.bytes.byteLength < 1 || input.bytes.byteLength > MAX_AUDIO_FILE_BYTES) {
    return null;
  }

  const id = randomUuidV4();
  const checksumSha256 = sha256Hex(input.bytes);
  const now = deps.now ? deps.now() : Date.now();
  const contextTag = contextTagForTime(new Date(now));
  const memoryNote = sanitizeMemoryNote(input.memoryNote);
  const fileName = `${id}.m4a`;

  await deps.fs.writeBytes('vault', fileName, input.bytes);
  try {
    await deps.db.insertRecordedClip({
      id,
      fileSizeBytes: input.bytes.byteLength,
      durationMs,
      checksumSha256,
      contextTag,
      memoryNote,
      createdAt: now,
      moodTag: input.moodTag,
      timeOfDayTag: contextTag as TimeOfDayTag,
    });
  } catch (err) {
    await deps.fs.deleteIfExists('vault', fileName).catch(() => undefined);
    throw err;
  }

  void deps.transfer.pumpOutbound().catch(() => undefined);
  if (deps.pushNudge) void deps.pushNudge().catch(() => undefined);

  return deps.db.getClipById(id);
}

// ============================================================================
// Playback with ~300 ms fade (Play All + single-clip)
// ============================================================================

export interface PlayableClip {
  id: string;
  uri: string;
  // Optional keepsake metadata used by weighted Sleep Queue shuffling.
  is_favorite?: 0 | 1;
  played_count?: number;
  last_played_at?: number | null;
  audio_state?: string;
  is_clip_locked?: 0 | 1;
}

const FADE_MS = 300;
const FADE_TICK_MS = 30;

export class PlaybackController {
  private player: AudioPlayer | null = null;
  private subscription: { remove: () => void } | null = null;
  private fadeTimer: ReturnType<typeof setInterval> | null = null;
  private queue: PlayableClip[] = [];
  private queueIndex = -1;
  private currentId: string | null = null;
  private onTrackChange?: (clipId: string | null) => void;
  private onFinishAll?: () => void;
  private sleepOnFinish: (() => void) | null = null;

  get playingId(): string | null {
    return this.currentId;
  }

  private clearFade(): void {
    if (this.fadeTimer) {
      clearInterval(this.fadeTimer);
      this.fadeTimer = null;
    }
  }

  private fadeTo(player: AudioPlayer, target: number, durationMs: number): Promise<void> {
    this.clearFade();
    return new Promise((resolve) => {
      const steps = Math.max(1, Math.floor(durationMs / FADE_TICK_MS));
      const start = player.volume;
      let i = 0;
      this.fadeTimer = setInterval(() => {
        i += 1;
        const v = start + ((target - start) * i) / steps;
        try {
          player.volume = Math.max(0, Math.min(1, v));
        } catch {
          // Player may already be released.
        }
        if (i >= steps) {
          this.clearFade();
          resolve();
        }
      }, FADE_TICK_MS);
    });
  }

  private releasePlayer(): void {
    this.clearFade();
    this.sleepOnFinish = null;
    try {
      this.subscription?.remove();
    } catch {
      // ignore
    }
    this.subscription = null;
    try {
      this.player?.pause();
      this.player?.remove();
    } catch {
      // ignore
    }
    this.player = null;
  }

  private async startClip(clip: PlayableClip): Promise<void> {
    this.releasePlayer();
    const player = createAudioPlayer({ uri: clip.uri });
    this.player = player;
    this.currentId = clip.id;
    this.onTrackChange?.(clip.id);
    player.volume = 0;
    this.subscription = player.addListener('playbackStatusUpdate', (status) => {
      if (status.didJustFinish && this.player === player) {
        void this.advance();
      }
    });
    player.play();
    await this.fadeTo(player, 1, FADE_MS);
  }

  private async advance(): Promise<void> {
    if (this.queueIndex + 1 < this.queue.length) {
      this.queueIndex += 1;
      await this.startClip(this.queue[this.queueIndex]);
    } else {
      this.stop();
      this.onFinishAll?.();
    }
  }

  async playSingle(clip: PlayableClip, callbacks?: { onTrackChange?: (id: string | null) => void }): Promise<void> {
    this.queue = [clip];
    this.queueIndex = 0;
    this.onTrackChange = callbacks?.onTrackChange;
    await this.startClip(clip);
  }

  async playAll(
    clips: PlayableClip[],
    callbacks?: {
      onTrackChange?: (id: string | null) => void;
      onFinishAll?: () => void;
    }
  ): Promise<void> {
    if (clips.length === 0) return;
    this.queue = [...clips];
    this.queueIndex = 0;
    this.onTrackChange = callbacks?.onTrackChange;
    this.onFinishAll = callbacks?.onFinishAll;
    await this.startClip(clips[0]);
  }

  /**
   * Sleep Audio Queue track entry: plays one clip and reports completion to
   * the SleepQueueEngine, which owns gap/timer/volume instead of this class.
   */
  async playSleepClip(
    clip: PlayableClip,
    callbacks: {
      onTrackChange?: (id: string | null) => void;
      onFinish: () => void;
      initialVolume?: number;
    }
  ): Promise<void> {
    this.releasePlayer();
    this.queue = [];
    this.queueIndex = -1;
    this.onFinishAll = undefined;
    this.onTrackChange = callbacks.onTrackChange;
    const player = createAudioPlayer({ uri: clip.uri });
    this.player = player;
    this.currentId = clip.id;
    this.onTrackChange?.(clip.id);
    player.volume = Math.max(0, Math.min(1, callbacks.initialVolume ?? 1));
    this.sleepOnFinish = callbacks.onFinish;
    this.subscription = player.addListener('playbackStatusUpdate', (status) => {
      if (status.didJustFinish && this.player === player) {
        const finish = this.sleepOnFinish;
        this.releasePlayer();
        this.currentId = null;
        this.onTrackChange?.(null);
        finish?.();
      }
    });
    player.play();
  }

  /** Live volume control used by the sleep timer's 30 s fade-out. */
  setVolume(volume: number): void {
    if (!this.player) return;
    try {
      this.player.volume = Math.max(0, Math.min(1, volume));
    } catch {
      // Player may already be released.
    }
  }

  async stop(): Promise<void> {
    const player = this.player;
    this.queue = [];
    this.queueIndex = -1;
    if (player) {
      await this.fadeTo(player, 0, FADE_MS).catch(() => undefined);
    }
    this.releasePlayer();
    this.currentId = null;
    this.onTrackChange?.(null);
  }
}
