// Phase 3 media-vault path + format helpers. The vault physically lives under
// <documentDirectory>/arsh/kisses; every relative path exposed to parcel code is
// confinement-checked against the `kisses/` prefix, a strict filename pattern,
// and the extension allowlist.
import {
  ALLOWED_MEDIA_EXTENSIONS,
  MAX_MEDIA_DURATION_MS,
  MAX_MEDIA_FILE_BYTES,
  MAX_MEDIA_NOTE_CHARS,
  MAX_PHOTO_INSTANT_BYTES,
  MAX_VIDEO_INSTANT_BYTES,
  VIDEO_INSTANT_MAX_MS,
  VIDEO_INSTANT_MIN_MS,
  type CanonicalMediaExtension,
  type MediaExtension,
  type MediaType,
} from '../types/models';
import { isSafeUuidV4 } from './protocol';

export const MEDIA_DIR_NAME = 'kisses' as const;
/** Required relative path prefix for parcel entries and any stored media ref. */
export const MEDIA_RELATIVE_PREFIX = 'kisses/';
export const MAX_MEDIA_ITEMS = 4_999;

const MEDIA_FILE_RE =
  /^kiss_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.(jpg|jpeg|png|webp|mp4|webm)$/i;
const MEDIA_RELATIVE_RE =
  /^kisses\/kiss_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.(jpg|jpeg|png|webp|mp4|webm)$/i;

export interface ParsedMediaPath {
  id: string;
  fileName: string;
  extension: CanonicalMediaExtension;
  relativePath: string;
}

export function normalizeMediaExtension(ext: string): CanonicalMediaExtension | null {
  const cleaned = ext.trim().toLowerCase().replace(/^\./, '');
  if (cleaned === 'jpeg' || cleaned === 'jpg') return 'jpg';
  if (cleaned === 'png' || cleaned === 'webp' || cleaned === 'mp4' || cleaned === 'webm') {
    return cleaned;
  }
  return null;
}

export function isAllowedMediaExtension(ext: string): ext is MediaExtension {
  return (ALLOWED_MEDIA_EXTENSIONS as readonly string[]).includes(ext.trim().toLowerCase().replace(/^\./, ''));
}

export function mediaTypeForExtension(ext: MediaExtension | CanonicalMediaExtension): MediaType {
  const canonical = normalizeMediaExtension(ext);
  if (!canonical) throw new Error(`UNSUPPORTED_MEDIA_EXTENSION:${ext}`);
  return canonical === 'mp4' || canonical === 'webm' ? 'video' : 'photo';
}

export function mediaMimeType(ext: MediaExtension | CanonicalMediaExtension): string {
  switch (normalizeMediaExtension(ext)) {
    case 'jpg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'mp4':
      return 'video/mp4';
    case 'webm':
      return 'video/webm';
    default:
      return 'application/octet-stream';
  }
}

export function extensionFromMimeType(mime: string | null | undefined): CanonicalMediaExtension | null {
  if (!mime) return null;
  const m = mime.toLowerCase();
  if (m === 'image/jpeg' || m === 'image/jpg' || m.includes('jpeg')) return 'jpg';
  if (m === 'image/png' || m.includes('png')) return 'png';
  if (m === 'image/webp' || m.includes('webp')) return 'webp';
  if (m === 'video/mp4' || m.includes('mp4')) return 'mp4';
  if (m === 'video/webm' || m.includes('webm')) return 'webm';
  return null;
}

/**
 * Sniff the container/file magic for allowlisted media. This prevents a parcel
 * or picked file from smuggling arbitrary bytes under an image/video extension.
 */
export function sniffMediaExtension(bytes: Uint8Array): CanonicalMediaExtension | null {
  if (bytes.byteLength < 4) return null;
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'png';
  }
  // WebP: "RIFF" .... "WEBP"
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'webp';
  }
  // MP4/ISO BMFF: "ftyp" box at offset 4.
  if (
    bytes.byteLength >= 12 &&
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    return 'mp4';
  }
  // WebM/Matroska EBML magic: 1A 45 DF A3
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
    return 'webm';
  }
  return null;
}

export function buildMediaFileName(id: string, ext: MediaExtension | CanonicalMediaExtension): string {
  const canonical = normalizeMediaExtension(ext);
  if (!canonical) throw new Error(`UNSUPPORTED_MEDIA_EXTENSION:${ext}`);
  if (!isSafeUuidV4(id)) throw new Error('INVALID_MEDIA_ID');
  return `kiss_${id.toLowerCase()}.${canonical}`;
}

/** Required `kisses/...` relative path for parcels and path-confinement checks. */
export function buildMediaRelativePath(
  id: string,
  ext: MediaExtension | CanonicalMediaExtension
): string {
  return `${MEDIA_RELATIVE_PREFIX}${buildMediaFileName(id, ext)}`;
}

/** Validates a basename stored in `media_items.file_name`; optionally binds to an id. */
export function parseMediaFileName(
  name: string,
  expectedId?: string
): { id: string; fileName: string; extension: CanonicalMediaExtension } | null {
  if (
    typeof name !== 'string' ||
    !name ||
    name.length > 80 ||
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..') ||
    name.includes('\0')
  ) {
    return null;
  }
  const match = MEDIA_FILE_RE.exec(name);
  if (!match) return null;
  const id = match[1].toLowerCase();
  const extension = normalizeMediaExtension(match[2]);
  if (!extension) return null;
  if (expectedId && id !== expectedId.toLowerCase()) return null;
  if (!isSafeUuidV4(id)) return null;
  return { id, fileName: name.toLowerCase(), extension };
}

export function isValidMediaFileName(name: string, expectedId?: string): boolean {
  return parseMediaFileName(name, expectedId) !== null;
}

/**
 * Strict path-confinement parser: only `kisses/kiss_<uuidv4>.<allowed-ext>`
 * is accepted. Rejects traversal, absolute paths, backslashes, NULs and any
 * extra directory segments.
 */
export function parseMediaRelativePath(path: string, expectedId?: string): ParsedMediaPath | null {
  if (
    typeof path !== 'string' ||
    !path.startsWith(MEDIA_RELATIVE_PREFIX) ||
    path.includes('..') ||
    path.includes('\\') ||
    path.includes('\0') ||
    path.startsWith('/')
  ) {
    return null;
  }
  const match = MEDIA_RELATIVE_RE.exec(path);
  if (!match) return null;
  const id = match[1].toLowerCase();
  const extension = normalizeMediaExtension(match[2]);
  if (!extension || !isSafeUuidV4(id)) return null;
  if (expectedId && id !== expectedId.toLowerCase()) return null;
  const fileName = `kiss_${id}.${extension}`;
  if (path !== `${MEDIA_RELATIVE_PREFIX}${fileName}`) return null;
  return { id, fileName, extension, relativePath: `${MEDIA_RELATIVE_PREFIX}${fileName}` };
}

export function validateMediaImport(
  bytes: Uint8Array,
  opts: {
    declaredFileName?: string | null;
    declaredMimeType?: string | null;
    durationMs?: number;
    note?: string;
    createdAtMs?: number;
  } = {}
): { extension: CanonicalMediaExtension; mediaType: MediaType; durationMs: number; note: string } {
  if (!bytes || bytes.byteLength < 1) throw new Error('EMPTY_MEDIA_FILE');
  if (bytes.byteLength > MAX_MEDIA_FILE_BYTES) throw new Error('MEDIA_FILE_TOO_LARGE');
  const sniffed = sniffMediaExtension(bytes);
  if (!sniffed) throw new Error('UNSUPPORTED_MEDIA_FORMAT');

  const declaredFromName = opts.declaredFileName
    ? normalizeMediaExtension(opts.declaredFileName.includes('.')
        ? opts.declaredFileName.slice(opts.declaredFileName.lastIndexOf('.') + 1)
        : '')
    : null;
  const declaredFromMime = extensionFromMimeType(opts.declaredMimeType);
  // Any declared type must agree with the sniffed magic; disagreeing metadata is
  // rejected instead of silently relabeling untrusted content.
  if (declaredFromName && declaredFromName !== sniffed) throw new Error('MEDIA_TYPE_MISMATCH');
  if (declaredFromMime && declaredFromMime !== sniffed) throw new Error('MEDIA_TYPE_MISMATCH');

  const durationRaw = opts.durationMs ?? 0;
  const durationMs = Number.isFinite(durationRaw)
    ? Math.min(MAX_MEDIA_DURATION_MS, Math.max(0, Math.trunc(durationRaw)))
    : 0;
  const note = String(opts.note ?? '').trim().slice(0, MAX_MEDIA_NOTE_CHARS);
  return { extension: sniffed, mediaType: mediaTypeForExtension(sniffed), durationMs, note };
}

/**
 * Strict validator for camera-captured photo instants. Unlike generic local
 * imports, a photo instant must be a canonical JPEG (FF D8 FF) within the
 * 8 MiB transfer ceiling; PNG/WebP/video bytes are rejected before transfer.
 */
export function validatePhotoInstantBytes(
  bytes: Uint8Array,
  opts: { note?: string; createdAtMs?: number } = {}
): { extension: 'jpg'; mediaType: 'photo'; durationMs: 0; note: string } {
  if (!bytes || bytes.byteLength < 1) throw new Error('EMPTY_MEDIA_FILE');
  if (bytes.byteLength > MAX_PHOTO_INSTANT_BYTES) throw new Error('PHOTO_INSTANT_TOO_LARGE');
  const validated = validateMediaImport(bytes, {
    declaredFileName: 'photo.jpg',
    declaredMimeType: 'image/jpeg',
    durationMs: 0,
    note: opts.note,
    createdAtMs: opts.createdAtMs,
  });
  if (validated.extension !== 'jpg' || validated.mediaType !== 'photo') {
    throw new Error('PHOTO_INSTANT_MUST_BE_JPEG');
  }
  return {
    extension: 'jpg',
    mediaType: 'photo',
    durationMs: 0,
    note: validated.note,
  };
}


/**
 * Strict validator for camera-recorded video Moments. MP4 only (ISO BMFF
 * `ftyp` magic at offset 4), 1.0–30.0 s, bounded by the existing 50 MiB vault
 * cap. Any declared extension/MIME must agree with the sniffed container.
 */
export function validateVideoInstantBytes(
  bytes: Uint8Array,
  opts: { durationMs: number; isMuted?: boolean; note?: string; createdAtMs?: number }
): { extension: 'mp4'; mediaType: 'video'; durationMs: number; note: string; isMuted: boolean } {
  if (!bytes || bytes.byteLength < 1) throw new Error('EMPTY_MEDIA_FILE');
  if (bytes.byteLength > MAX_VIDEO_INSTANT_BYTES) throw new Error('VIDEO_INSTANT_TOO_LARGE');
  const rawDuration = opts.durationMs;
  if (!Number.isFinite(rawDuration) || rawDuration < VIDEO_INSTANT_MIN_MS) {
    throw new Error('VIDEO_INSTANT_TOO_SHORT');
  }
  if (rawDuration > VIDEO_INSTANT_MAX_MS) {
    throw new Error('VIDEO_INSTANT_TOO_LONG');
  }
  const durationMs = Math.trunc(rawDuration);
  // Sniff the container before generic import validation so non-MP4 bytes get
  // the dedicated video-moment error (and never a misleading MIME mismatch).
  const sniffed = sniffMediaExtension(bytes);
  if (sniffed !== 'mp4') throw new Error('VIDEO_INSTANT_MUST_BE_MP4');
  const validated = validateMediaImport(bytes, {
    declaredFileName: 'video.mp4',
    declaredMimeType: 'video/mp4',
    durationMs,
    note: opts.note,
    createdAtMs: opts.createdAtMs,
  });
  if (validated.extension !== 'mp4' || validated.mediaType !== 'video') {
    throw new Error('VIDEO_INSTANT_MUST_BE_MP4');
  }
  return {
    extension: 'mp4',
    mediaType: 'video',
    durationMs,
    note: validated.note,
    isMuted: opts.isMuted === true,
  };
}
