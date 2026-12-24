// Phase 3.1 Moments video capture pipeline.
// Raw camera recordings live in the cache directory; this module validates the
// duration, MP4 `ftyp` magic, SHA/size ceiling (50 MiB) and always removes the
// temporary recording in `finally`, on both success and failure.
import { File } from 'expo-file-system';
import {
  MAX_VIDEO_INSTANT_BYTES,
  VIDEO_INSTANT_MAX_DURATION_SEC,
  VIDEO_INSTANT_MAX_MS,
  VIDEO_INSTANT_MIN_MS,
  VIDEO_INSTANT_VIDEO_QUALITY,
} from '../types/models';
import { sha256Hex } from '../utils/crypto';
import { validateVideoInstantBytes } from '../utils/media';

export const VIDEO_INSTANT_RECORD_OPTIONS = {
  maxDuration: VIDEO_INSTANT_MAX_DURATION_SEC,
} as const;

export interface VideoCaptureDeps {
  readBytes(uri: string): Promise<Uint8Array>;
  deleteFile(uri: string): Promise<void>;
  sha256Hex?(bytes: Uint8Array): string;
}

export interface PreparedVideoInstant {
  bytes: Uint8Array;
  durationMs: number;
  isMuted: boolean;
  sha256: string;
}

export const defaultVideoCaptureDeps: VideoCaptureDeps = {
  async readBytes(uri) {
    return new File(uri).bytes();
  },
  async deleteFile(uri) {
    const file = new File(uri);
    if (file.exists) file.delete();
  },
  sha256Hex,
};

/** Best-effort deletion of a discarded recording cache file. */
export async function discardVideoRecording(
  uri: string | null | undefined,
  deps: Pick<VideoCaptureDeps, 'deleteFile'> = defaultVideoCaptureDeps
): Promise<void> {
  if (!uri) return;
  try {
    await deps.deleteFile(uri);
  } catch {
    // Cache cleanup is best-effort.
  }
}

/**
 * Builds a validated video Moment from a finished camera recording.
 * Short clips (< 1.0 s) are discarded silently (returns null). The temp cache
 * file is always deleted in `finally`, regardless of outcome.
 */
export async function buildVideoInstantFromRecording(
  rawUri: string | null | undefined,
  durationMs: number,
  opts: { isMuted?: boolean; note?: string } = {},
  deps: VideoCaptureDeps = defaultVideoCaptureDeps
): Promise<PreparedVideoInstant | null> {
  try {
    if (!Number.isFinite(durationMs) || durationMs < VIDEO_INSTANT_MIN_MS) {
      return null;
    }
    if (durationMs > VIDEO_INSTANT_MAX_MS) {
      throw new Error('VIDEO_INSTANT_TOO_LONG');
    }
    if (!rawUri) throw new Error('VIDEO_RECORDING_MISSING');
    const bytes = await deps.readBytes(rawUri);
    const validated = validateVideoInstantBytes(bytes, {
      durationMs,
      isMuted: opts.isMuted === true,
      note: opts.note,
    });
    if (bytes.byteLength > MAX_VIDEO_INSTANT_BYTES) {
      throw new Error('VIDEO_INSTANT_TOO_LARGE');
    }
    const hash = (deps.sha256Hex ?? sha256Hex)(bytes);
    return {
      bytes,
      durationMs: validated.durationMs,
      isMuted: validated.isMuted,
      sha256: hash,
    };
  } finally {
    await discardVideoRecording(rawUri, deps);
  }
}

export { VIDEO_INSTANT_VIDEO_QUALITY };
