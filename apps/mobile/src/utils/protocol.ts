// Wire codec + validators (spec §7.1, §8.2). Every byte/frame is validated
// here before it reaches disk, SQLite or transfer logic.
import {
  MAX_AUDIO_CHUNK_BYTES,
  MAX_AUDIO_FILE_BYTES,
  MAX_BINARY_FRAME_BYTES,
  MAX_CONTEXT_TAG_CHARS,
  MAX_DURATION_MS,
  MAX_JSON_FRAME_BYTES,
  MAX_MEMORY_NOTE_CHARS,
  MAX_MEDIA_FILE_BYTES,
  MAX_PHOTO_INSTANT_BYTES,
  MAX_VIDEO_INSTANT_BYTES,
  MIN_BINARY_FRAME_BYTES,
  MIN_DURATION_MS,
  VIDEO_INSTANT_MAX_MS,
  VIDEO_INSTANT_MIN_MS,
  WIRE_PROTOCOL_VERSION,
  type AckFrame,
  type ClipEndFrame,
  type ClipMetaFrame,
  type ControlFrame,
  type DeleteClipFrame,
  type DeleteMomentFrame,
  type NackReason,
  type SharedClipMetadata,
} from '../types/models';
import { isMoodTag, isTimeOfDayTag } from './keepsakeMeta';

export const UUID_V4_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

export function utf8ByteLength(str: string): number {
  return textEncoder.encode(str).length;
}

/** Rejects anything outside strict RFC 4122 v4 — blocks '../evil', slashes, null bytes. */
export function isSafeUuidV4(id: unknown): id is string {
  return typeof id === 'string' && id.length === 36 && UUID_V4_RE.test(id);
}

export function isSha256Hex(v: unknown): v is string {
  return typeof v === 'string' && SHA256_HEX_RE.test(v);
}

// ---------- binary audio frames (spec §7.1) ----------

export type EncodeFrameResult = { ok: true; frame: Uint8Array } | { ok: false; error: string };
export type DecodeFrameResult =
  | { ok: true; version: number; id: string; chunk: Uint8Array }
  | { ok: false; error: 'INVALID_FRAME'; id: string | null };

export type DecodedBinaryFrame =
  | { ok: true; clipId: string; payload: Uint8Array }
  | { ok: false; reason: 'INVALID_FRAME' };

/** Throwing encoder for the transfer engine: [0x01][36B ASCII UUIDv4][chunk]. */
export function encodeBinaryAudioFrame(clipId: string, chunk: Uint8Array): Uint8Array {
  if (!isSafeUuidV4(clipId)) throw new Error('INVALID_CLIP_UUID');
  if (chunk.byteLength < 1 || chunk.byteLength > MAX_AUDIO_CHUNK_BYTES) {
    throw new Error('INVALID_CHUNK_SIZE');
  }
  const frame = new Uint8Array(1 + 36 + chunk.byteLength);
  frame[0] = WIRE_PROTOCOL_VERSION;
  frame.set(textEncoder.encode(clipId), 1);
  frame.set(chunk, 37);
  return frame;
}

export function decodeBinaryAudioFrame(raw: Uint8Array): DecodedBinaryFrame {
  if (raw.byteLength < MIN_BINARY_FRAME_BYTES || raw.byteLength > MAX_BINARY_FRAME_BYTES) {
    return { ok: false, reason: 'INVALID_FRAME' };
  }
  if (raw[0] !== WIRE_PROTOCOL_VERSION) {
    return { ok: false, reason: 'INVALID_FRAME' };
  }
  let clipId: string;
  try {
    clipId = textDecoder.decode(raw.subarray(1, 37));
  } catch {
    return { ok: false, reason: 'INVALID_FRAME' };
  }
  if (!isSafeUuidV4(clipId)) {
    return { ok: false, reason: 'INVALID_FRAME' };
  }
  return { ok: true, clipId, payload: raw.subarray(37) };
}

/** Result-style encoder kept for Phase 1 callers/tests. */
export function encodeBinaryFrame(id: string, chunk: Uint8Array): EncodeFrameResult {
  if (!isSafeUuidV4(id)) return { ok: false, error: 'INVALID_CLIP_ID' };
  if (chunk.byteLength < 1 || chunk.byteLength > MAX_AUDIO_CHUNK_BYTES) {
    return { ok: false, error: 'INVALID_CHUNK_SIZE' };
  }
  return { ok: true, frame: encodeBinaryAudioFrame(id, chunk) };
}

/** Best-effort extraction of the 36-byte ASCII id (for NACK correlation). */
export function extractFrameId(frame: Uint8Array): string | null {
  if (frame.byteLength < MIN_BINARY_FRAME_BYTES) return null;
  let id = '';
  for (let i = 1; i <= 36; i++) {
    const c = frame[i];
    if (c < 0x20 || c > 0x7e) return null;
    id += String.fromCharCode(c);
  }
  return UUID_V4_RE.test(id) ? id.toLowerCase() : null;
}

export function decodeBinaryFrame(frame: Uint8Array): DecodeFrameResult {
  if (frame.byteLength < MIN_BINARY_FRAME_BYTES || frame.byteLength > MAX_BINARY_FRAME_BYTES) {
    return { ok: false, error: 'INVALID_FRAME', id: null };
  }
  if (frame[0] !== WIRE_PROTOCOL_VERSION) {
    return { ok: false, error: 'INVALID_FRAME', id: null };
  }
  const id = extractFrameId(frame);
  if (id === null) return { ok: false, error: 'INVALID_FRAME', id: null };
  return { ok: true, version: frame[0], id, chunk: frame.subarray(37) };
}

// ---------- JSON control frames ----------

export function serializeControlFrame(frame: ControlFrame): string {
  const json = JSON.stringify(frame);
  if (utf8ByteLength(json) > MAX_JSON_FRAME_BYTES) {
    throw new Error(`FRAME_TOO_LARGE:${frame.type}`);
  }
  return json;
}

/** Parses a JSON control frame; rejects > 64 KB (UTF-8 bytes) and bad envelopes. */
export function parseControlFrame(json: string): ControlFrame | null {
  if (typeof json !== 'string' || utf8ByteLength(json) > MAX_JSON_FRAME_BYTES) return null;
  try {
    const obj = JSON.parse(json) as Partial<ControlFrame>;
    if (!obj || typeof obj !== 'object' || obj.v !== WIRE_PROTOCOL_VERSION) return null;
    if (typeof obj.type !== 'string') return null;
    return obj as ControlFrame;
  } catch {
    return null;
  }
}

const NOTE_OK = (v: unknown): boolean =>
  v === null || (typeof v === 'string' && v.length <= MAX_MEMORY_NOTE_CHARS);
const TAG_OK = (v: unknown): boolean => typeof v === 'string' && v.length <= MAX_CONTEXT_TAG_CHARS;
const TS_NULLABLE = (v: unknown): boolean => v === null || (typeof v === 'number' && Number.isFinite(v));

/** True only for an explicitly tagged Phase 3.1 photo instant meta frame. */
export function isPhotoInstantMeta(meta: Partial<ClipMetaFrame>): boolean {
  return !!meta && meta.item_kind === 'photo_instant';
}

/** True only for an explicitly tagged Phase 3.1 video moment meta frame. */
export function isVideoInstantMeta(meta: Partial<ClipMetaFrame>): boolean {
  return !!meta && meta.item_kind === 'video_instant';
}

/** True for either P2P media moment (photo or video), never audio clips. */
export function isMediaInstantMeta(meta: Partial<ClipMetaFrame>): boolean {
  return isPhotoInstantMeta(meta) || isVideoInstantMeta(meta);
}

export function isValidClipMeta(meta: Partial<ClipMetaFrame>): meta is ClipMetaFrame {
  if (!meta || meta.type !== 'CLIP_META' || meta.v !== WIRE_PROTOCOL_VERSION) return false;
  const kind = meta.item_kind ?? 'audio';
  if (kind !== 'audio' && kind !== 'photo_instant' && kind !== 'video_instant') return false;
  if (kind === 'photo_instant') {
    // Photo instants are always JPEG photos: zero audio duration, a valid
    // keepsake mood tag, and a time-of-day context tag.
    return (
      isSafeUuidV4(meta.id) &&
      (meta.originDirection === 'sent_by_sender' ||
        meta.originDirection === 'originally_from_peer') &&
      typeof meta.isResync === 'boolean' &&
      typeof meta.createdAt === 'number' &&
      Number.isFinite(meta.createdAt) &&
      meta.durationMs === 0 &&
      Number.isInteger(meta.fileSizeBytes) &&
      meta.fileSizeBytes! >= 1 &&
      meta.fileSizeBytes! <= MAX_PHOTO_INSTANT_BYTES &&
      isSha256Hex(meta.checksumSha256) &&
      isMoodTag(meta.moodTag) &&
      isTimeOfDayTag(meta.contextTag) &&
      NOTE_OK(meta.memoryNote)
    );
  }
  if (kind === 'video_instant') {
    return (
      isSafeUuidV4(meta.id) &&
      (meta.originDirection === 'sent_by_sender' ||
        meta.originDirection === 'originally_from_peer') &&
      typeof meta.isResync === 'boolean' &&
      typeof meta.createdAt === 'number' &&
      Number.isFinite(meta.createdAt) &&
      Number.isInteger(meta.durationMs) &&
      meta.durationMs! >= VIDEO_INSTANT_MIN_MS &&
      meta.durationMs! <= VIDEO_INSTANT_MAX_MS &&
      Number.isInteger(meta.fileSizeBytes) &&
      meta.fileSizeBytes! >= 1 &&
      meta.fileSizeBytes! <= MAX_VIDEO_INSTANT_BYTES &&
      isSha256Hex(meta.checksumSha256) &&
      isMoodTag(meta.moodTag) &&
      isTimeOfDayTag(meta.contextTag) &&
      NOTE_OK(meta.memoryNote) &&
      (meta.isMuted === undefined || typeof meta.isMuted === 'boolean')
    );
  }
  return (
    isSafeUuidV4(meta.id) &&
    (meta.originDirection === 'sent_by_sender' || meta.originDirection === 'originally_from_peer') &&
    typeof meta.isResync === 'boolean' &&
    typeof meta.createdAt === 'number' &&
    Number.isInteger(meta.durationMs) &&
    meta.durationMs! >= MIN_DURATION_MS &&
    meta.durationMs! <= MAX_DURATION_MS &&
    Number.isInteger(meta.fileSizeBytes) &&
    meta.fileSizeBytes! >= 1 &&
    meta.fileSizeBytes! <= MAX_AUDIO_FILE_BYTES &&
    isSha256Hex(meta.checksumSha256) &&
    TAG_OK(meta.contextTag) &&
    NOTE_OK(meta.memoryNote)
  );
}

export function isValidSharedMetadata(m: Partial<SharedClipMetadata>): m is SharedClipMetadata {
  return (
    !!m &&
    isSafeUuidV4(m.id) &&
    (m.originDirection === 'sent_by_sender' || m.originDirection === 'originally_from_peer') &&
    typeof m.createdAt === 'number' &&
    Number.isInteger(m.durationMs) &&
    m.durationMs! >= MIN_DURATION_MS &&
    m.durationMs! <= MAX_DURATION_MS &&
    Number.isInteger(m.fileSizeBytes) &&
    m.fileSizeBytes! >= 1 &&
    m.fileSizeBytes! <= MAX_AUDIO_FILE_BYTES &&
    isSha256Hex(m.checksumSha256) &&
    TAG_OK(m.contextTag) &&
    NOTE_OK(m.memoryNote) &&
    TS_NULLABLE(m.deliveredAt) &&
    TS_NULLABLE(m.receivedAt) &&
    typeof m.peerHasPlayableAudio === 'boolean'
  );
}

export function isValidClipEnd(f: Partial<ClipEndFrame>): f is ClipEndFrame {
  return (
    !!f &&
    f.type === 'CLIP_END' &&
    f.v === WIRE_PROTOCOL_VERSION &&
    isSafeUuidV4(f.id) &&
    Number.isInteger(f.totalBytes) &&
    f.totalBytes! >= 1 &&
    f.totalBytes! <= MAX_MEDIA_FILE_BYTES &&
    isSha256Hex(f.checksumSha256)
  );
}

export function isValidAck(f: Partial<AckFrame>): f is AckFrame {
  return (
    !!f &&
    f.type === 'ACK' &&
    f.v === WIRE_PROTOCOL_VERSION &&
    isSafeUuidV4(f.id) &&
    typeof f.receivedAt === 'number'
  );
}

const NACK_REASONS: readonly NackReason[] = [
  'CHECKSUM_MISMATCH',
  'SIZE_MISMATCH',
  'SIZE_EXCEEDED',
  'WRITE_ERROR',
  'STORAGE_FULL',
  'ID_CONFLICT',
  'UNEXPECTED_CHUNK',
  'INVALID_FRAME',
  'PAIRING_UNVERIFIED',
];

function isValidDeleteFrame(f: Partial<DeleteClipFrame | DeleteMomentFrame>): boolean {
  return (
    !!f &&
    isSafeUuidV4(f.id) &&
    typeof f.deletedAt === 'number' &&
    Number.isFinite(f.deletedAt) &&
    f.deletedAt >= 0 &&
    Number.isInteger(f.deletedAt)
  );
}

export function isValidDeleteClip(f: Partial<DeleteClipFrame>): f is DeleteClipFrame {
  return !!f && f.type === 'DELETE_CLIP' && f.v === WIRE_PROTOCOL_VERSION && isValidDeleteFrame(f);
}

export function isValidDeleteMoment(f: Partial<DeleteMomentFrame>): f is DeleteMomentFrame {
  return !!f && f.type === 'DELETE_MOMENT' && f.v === WIRE_PROTOCOL_VERSION && isValidDeleteFrame(f);
}

/** Strict runtime schema check for every Phase 2 control frame. */
export function isValidControlFrame(frame: unknown): frame is ControlFrame {
  if (typeof frame !== 'object' || frame === null) return false;
  const f = frame as Record<string, any>;
  if (f.v !== WIRE_PROTOCOL_VERSION || typeof f.type !== 'string') return false;
  switch (f.type) {
    case 'CLIP_META':
      return isValidClipMeta(f as ClipMetaFrame);
    case 'CLIP_END':
      return isValidClipEnd(f as ClipEndFrame);
    case 'ACK':
      return isValidAck(f as AckFrame);
    case 'NACK':
      return (
        (f.id === null || isSafeUuidV4(f.id)) &&
        typeof f.reason === 'string' &&
        NACK_REASONS.includes(f.reason as NackReason)
      );
    case 'CLIP_ABORT':
      return (
        isSafeUuidV4(f.id) &&
        (f.reason === 'APP_BACKGROUNDED' ||
          f.reason === 'USER_DELETED' ||
          f.reason === 'CHANNEL_CLOSING')
      );
    case 'DELETE_CLIP':
      return isValidDeleteClip(f as DeleteClipFrame);
    case 'DELETE_MOMENT':
      return isValidDeleteMoment(f as DeleteMomentFrame);
    case 'MANIFEST_BEGIN':
      return (
        isSafeUuidV4(f.snapshotId) &&
        Number.isInteger(f.manifestGen) &&
        Number.isInteger(f.totalPages) &&
        f.totalPages >= 0 &&
        Number.isInteger(f.totalClipCount) &&
        f.totalClipCount >= 0 &&
        isSha256Hex(f.digestSha256)
      );
    case 'MANIFEST_PAGE':
      return (
        isSafeUuidV4(f.snapshotId) &&
        Number.isInteger(f.pageIndex) &&
        f.pageIndex >= 0 &&
        Array.isArray(f.entries)
      );
    case 'MANIFEST_END':
      return (
        isSafeUuidV4(f.snapshotId) &&
        Number.isInteger(f.totalPages) &&
        f.totalPages >= 0 &&
        Number.isInteger(f.totalClipCount) &&
        f.totalClipCount >= 0 &&
        isSha256Hex(f.digestSha256)
      );
    case 'MANIFEST_WANT':
      return (
        isSafeUuidV4(f.snapshotId) &&
        Array.isArray(f.requestedIds) &&
        f.maxRequestSize === 500 &&
        f.audioRequired === true &&
        (f.reason === 'missing_local' || f.reason === 'corrupt_repair') &&
        typeof f.snapshotComplete === 'boolean'
      );
    case 'MANIFEST_ABORT':
      return (
        isSafeUuidV4(f.snapshotId) &&
        (f.reason === 'INVALID_SEQUENCE' ||
          f.reason === 'DIGEST_MISMATCH' ||
          f.reason === 'SCHEMA_ERROR' ||
          f.reason === 'DISCONNECTED' ||
          f.reason === 'APP_BACKGROUNDED')
      );
    default:
      return false;
  }
}

/**
 * Deterministic canonical JSON string for MANIFEST_BEGIN / MANIFEST_END
 * digestSha256. Fixed-order tuples guarantee identical bytes on both phones
 * regardless of object property insertion order.
 */
export function canonicalizeManifestEntries(entries: SharedClipMetadata[]): string {
  const sorted = [...entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return JSON.stringify(
    sorted.map((e) => [
      e.id,
      e.originDirection,
      e.createdAt,
      e.durationMs,
      e.fileSizeBytes,
      e.checksumSha256,
      e.contextTag,
      e.memoryNote,
      e.deliveredAt,
      e.receivedAt,
      e.peerHasPlayableAudio,
    ])
  );
}
