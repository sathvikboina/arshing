// Phase 3 versioned keepsake parcel container (.arsh).
// [ "ARSHK1" (6B) ][ headerLenBE (4B) ][ headerJson ][ AES-256-GCM ciphertext ][ 16B tag ]
// Magic + headerLen + headerJson are authenticated as GCM AAD, and the KDF
// floor matches ARSH1 (.arshbak): PBKDF2-HMAC-SHA256 default 600k (310k–2M),
// AES-256-GCM, and a minimum 10-character password.
//
// Inside the encrypted ZIP only `manifest.json` and `kisses/kiss_<uuid>.<ext>`
// entries are accepted (strict path confinement, extension allowlist, per-file
// and total size caps, symlink/duplicate/zip-bomb rejection).
import QuickCrypto from 'react-native-quick-crypto';
import { Unzip, UnzipInflate, zipSync } from 'fflate';
import {
  ALLOWED_MEDIA_EXTENSIONS,
  MAX_MEDIA_DURATION_MS,
  MAX_MEDIA_FILE_BYTES,
  MAX_MEDIA_TOTAL_BYTES,
  MOOD_TAGS,
  TIME_OF_DAY_TAGS,
  type ClipDirection,
  type MediaType,
  type MoodTag,
  type TimeOfDayTag,
} from '../types/models';
import {
  MAX_PBKDF2_ITERATIONS,
  MIN_PBKDF2_ITERATIONS,
  MIN_PASSWORD_CHARS,
} from './arshbak';
import { sha256Hex } from '../utils/crypto';
import { isSafeUuidV4 } from '../utils/protocol';
import {
  MEDIA_RELATIVE_PREFIX,
  buildMediaFileName,
  buildMediaRelativePath,
  mediaTypeForExtension,
  normalizeMediaExtension,
  parseMediaRelativePath,
  sniffMediaExtension,
} from '../utils/media';

const Buf = QuickCrypto.Buffer;

export const PARCEL_MAGIC = 'ARSHK1';
export const PARCEL_MAGIC_BYTES = new TextEncoder().encode(PARCEL_MAGIC); // 6 bytes
export const PARCEL_HEADER_MAX_BYTES = 4_096;
export const PARCEL_GCM_TAG_BYTES = 16;
export const PARCEL_IV_BYTES = 12;
export const PARCEL_SALT_BYTES = 32;
export const DEFAULT_PARCEL_PBKDF2_ITERATIONS = 600_000;
export const MAX_PARCEL_MANIFEST_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_PARCEL_ENTRIES = 500; // includes manifest.json
export const MAX_PARCEL_ITEMS = MAX_PARCEL_ENTRIES - 1;
export const MAX_PARCEL_PRESETS = 50;
export const PARCEL_FREE_DISK_RESERVE_BYTES = 50 * 1024 * 1024;
export const PARCEL_FILE_EXTENSION = 'arsh';

export type ParcelKind = 'FULL_VAULT' | 'SINGLE_KISS';

export interface ParcelHeader {
  format: 'arsh-parcel';
  version: 1;
  kdf: 'PBKDF2-HMAC-SHA256';
  iterations: number;
  saltHex: string;
  ivHex: string;
  cipher: 'AES-256-GCM';
  createdAt: number;
  kind: ParcelKind;
  itemCount: number;
  presetCount: number;
}

export interface ParcelMediaMeta {
  id: string;
  mediaType: MediaType;
  senderOriginal: ClipDirection;
  entryName: string; // kisses/kiss_<uuid>.<ext>
  extension: string; // canonical jpg/png/webp/mp4/webm
  fileName: string; // kiss_<uuid>.<ext>
  fileSizeBytes: number;
  checksumSha256: string;
  durationMs: number;
  note: string;
  moodTag: MoodTag;
  timeOfDayTag: TimeOfDayTag;
  isFavorite: 0 | 1;
  isClipLocked: 0 | 1;
  createdAtMs: number;
}

export interface ParcelPreset {
  title: string;
  includeVoice: boolean;
  includeVideo: boolean;
  includePhoto: boolean;
  favoritesOnly: boolean;
  partnerOnly: boolean;
  moodFilterCsv: string;
  shuffle: boolean;
  photoDurationSec: number;
  audioPauseSec: number;
}

export interface ParcelManifest {
  version: 1;
  kind: ParcelKind;
  exportedAt: number;
  myName: string;
  partnerName: string;
  items: ParcelMediaMeta[];
  presets: ParcelPreset[];
}

export interface ParcelPayload {
  manifest: ParcelManifest;
  /** Keyed by entryName (`kisses/kiss_<uuid>.<ext>`). */
  files: Map<string, Uint8Array>;
}

export type ParcelErrorCode =
  | 'PASSWORD_TOO_SHORT'
  | 'INVALID_MAGIC'
  | 'INVALID_HEADER'
  | 'UNSUPPORTED_KDF_PARAMS'
  | 'DECRYPTION_FAILED'
  | 'UNSAFE_ZIP_ENTRY'
  | 'ZIP_BOMB_LIMIT'
  | 'ENTRY_TOO_LARGE'
  | 'TOO_MANY_ENTRIES'
  | 'MISSING_REQUIRED_ENTRY'
  | 'INVALID_MANIFEST'
  | 'UNSUPPORTED_MEDIA'
  | 'CHECKSUM_MISMATCH'
  | 'SIZE_MISMATCH';

export class ParcelError extends Error {
  constructor(
    public readonly code: ParcelErrorCode,
    message?: string
  ) {
    super(message ?? code);
    this.name = 'ParcelError';
  }
}

function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function writeUint32BE(val: number): Uint8Array {
  const out = new Uint8Array(4);
  out[0] = (val >>> 24) & 0xff;
  out[1] = (val >>> 16) & 0xff;
  out[2] = (val >>> 8) & 0xff;
  out[3] = val & 0xff;
  return out;
}

function readU16LE(buf: Uint8Array, offset: number): number {
  return (buf[offset] | (buf[offset + 1] << 8)) >>> 0;
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset] |
      (buf[offset + 1] << 8) |
      (buf[offset + 2] << 16) |
      (buf[offset + 3] << 24)) >>>
    0
  );
}

function isParcelKind(v: unknown): v is ParcelKind {
  return v === 'FULL_VAULT' || v === 'SINGLE_KISS';
}

export function deriveParcelKey(
  password: string,
  saltHex: string,
  iterations: number
): Uint8Array {
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new ParcelError(
      'UNSUPPORTED_KDF_PARAMS',
      `Iterations ${iterations} outside [${MIN_PBKDF2_ITERATIONS}, ${MAX_PBKDF2_ITERATIONS}]`
    );
  }
  return new Uint8Array(
    QuickCrypto.pbkdf2Sync(
      Buf.from(password, 'utf8'),
      Buf.from(saltHex, 'hex'),
      iterations,
      32,
      'sha256'
    )
  );
}

function validatePreset(preset: unknown): ParcelPreset {
  if (!preset || typeof preset !== 'object' || Array.isArray(preset)) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_PRESET');
  }
  const p = preset as Record<string, unknown>;
  if (typeof p.title !== 'string') throw new ParcelError('INVALID_MANIFEST', 'INVALID_PRESET_TITLE');
  const title = p.title.replace(/\s+/g, ' ').trim();
  if (title.length < 1 || title.length > 64) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_PRESET_TITLE');
  }
  for (const key of [
    'includeVoice',
    'includeVideo',
    'includePhoto',
    'favoritesOnly',
    'partnerOnly',
    'shuffle',
  ] as const) {
    if (typeof p[key] !== 'boolean') {
      throw new ParcelError('INVALID_MANIFEST', `INVALID_PRESET_${key.toUpperCase()}`);
    }
  }
  if (typeof p.moodFilterCsv !== 'string' || p.moodFilterCsv.length > 128) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_PRESET_MOOD');
  }
  const moods = p.moodFilterCsv === '' ? [] : p.moodFilterCsv.split(',');
  if (
    moods.some(
      (m) => !(MOOD_TAGS as readonly string[]).includes(m) || m.length === 0
    ) ||
    new Set(moods).size !== moods.length
  ) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_PRESET_MOOD');
  }
  if (
    !Number.isInteger(p.photoDurationSec) ||
    (p.photoDurationSec as number) < 1 ||
    (p.photoDurationSec as number) > 30
  ) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_PRESET_PHOTO_DURATION');
  }
  if (
    !Number.isInteger(p.audioPauseSec) ||
    (p.audioPauseSec as number) < 1 ||
    (p.audioPauseSec as number) > 30
  ) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_PRESET_AUDIO_PAUSE');
  }
  return {
    title,
    includeVoice: p.includeVoice as boolean,
    includeVideo: p.includeVideo as boolean,
    includePhoto: p.includePhoto as boolean,
    favoritesOnly: p.favoritesOnly as boolean,
    partnerOnly: p.partnerOnly as boolean,
    moodFilterCsv: p.moodFilterCsv,
    shuffle: p.shuffle as boolean,
    photoDurationSec: p.photoDurationSec as number,
    audioPauseSec: p.audioPauseSec as number,
  };
}

function validateMediaMeta(meta: unknown): ParcelMediaMeta {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_META');
  }
  const m = meta as Record<string, unknown>;
  if (typeof m.id !== 'string' || !isSafeUuidV4(m.id.toLowerCase())) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_ID');
  }
  const id = m.id.toLowerCase();
  if (m.mediaType !== 'photo' && m.mediaType !== 'video') {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_TYPE');
  }
  if (m.senderOriginal !== 'sent' && m.senderOriginal !== 'received') {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_SENDER');
  }
  if (typeof m.extension !== 'string' || !(ALLOWED_MEDIA_EXTENSIONS as readonly string[]).includes(m.extension.toLowerCase())) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_EXTENSION');
  }
  const extension = normalizeMediaExtension(m.extension);
  if (!extension || m.extension !== extension) {
    // Parcel filenames use canonical lowercase extensions; `.jpeg` is accepted
    // on local import but normalized to `.jpg` before it can be sealed.
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_EXTENSION');
  }
  if (mediaTypeForExtension(extension) !== m.mediaType) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_TYPE');
  }
  if (typeof m.fileName !== 'string' || typeof m.entryName !== 'string') {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_PATH');
  }
  const expectedFileName = buildMediaFileName(id, extension);
  if (m.fileName !== expectedFileName) {
    throw new ParcelError('UNSAFE_ZIP_ENTRY', `MEDIA_PATH_MISMATCH:${m.fileName}`);
  }
  const expectedEntry = buildMediaRelativePath(id, extension);
  if (
    m.entryName !== expectedEntry ||
    !m.entryName.startsWith(MEDIA_RELATIVE_PREFIX) ||
    !parseMediaRelativePath(m.entryName, id)
  ) {
    throw new ParcelError('UNSAFE_ZIP_ENTRY', `MEDIA_PATH_MISMATCH:${m.entryName}`);
  }
  if (
    !Number.isInteger(m.fileSizeBytes) ||
    (m.fileSizeBytes as number) < 1 ||
    (m.fileSizeBytes as number) > MAX_MEDIA_FILE_BYTES
  ) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_SIZE');
  }
  if (typeof m.checksumSha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(m.checksumSha256)) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_CHECKSUM');
  }
  if (
    !Number.isFinite(m.durationMs) ||
    (m.durationMs as number) < 0 ||
    (m.durationMs as number) > MAX_MEDIA_DURATION_MS
  ) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_DURATION');
  }
  if (typeof m.note !== 'string' || m.note.length > 120) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_NOTE');
  }
  if (typeof m.moodTag !== 'string' || !(MOOD_TAGS as readonly string[]).includes(m.moodTag)) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_MOOD');
  }
  if (
    typeof m.timeOfDayTag !== 'string' ||
    !(TIME_OF_DAY_TAGS as readonly string[]).includes(m.timeOfDayTag)
  ) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_TIME_OF_DAY');
  }
  if (m.isFavorite !== 0 && m.isFavorite !== 1) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_FAVORITE');
  }
  if (m.isClipLocked !== 0 && m.isClipLocked !== 1) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_LOCK');
  }
  if (!Number.isFinite(m.createdAtMs)) {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_MEDIA_TIMESTAMP');
  }
  return {
    id,
    mediaType: m.mediaType as MediaType,
    senderOriginal: m.senderOriginal as ClipDirection,
    entryName: expectedEntry,
    extension,
    fileName: expectedFileName,
    fileSizeBytes: m.fileSizeBytes as number,
    checksumSha256: (m.checksumSha256 as string).toLowerCase(),
    durationMs: Math.trunc(m.durationMs as number),
    note: m.note,
    moodTag: m.moodTag as MoodTag,
    timeOfDayTag: m.timeOfDayTag as TimeOfDayTag,
    isFavorite: m.isFavorite as 0 | 1,
    isClipLocked: m.isClipLocked as 0 | 1,
    createdAtMs: Math.trunc(m.createdAtMs as number),
  };
}

function validateManifestShape(value: unknown): {
  manifest: Omit<ParcelManifest, 'items' | 'presets'>;
  itemsRaw: unknown[];
  presetsRaw: unknown[];
  items: ParcelMediaMeta[];
  presets: ParcelPreset[];
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new ParcelError('INVALID_MANIFEST');
  }
  const m = value as Record<string, unknown>;
  if (
    m.version !== 1 ||
    !isParcelKind(m.kind) ||
    typeof m.exportedAt !== 'number' ||
    !Number.isFinite(m.exportedAt) ||
    typeof m.myName !== 'string' ||
    m.myName.length > 64 ||
    typeof m.partnerName !== 'string' ||
    m.partnerName.length > 64 ||
    !Array.isArray(m.items) ||
    !Array.isArray(m.presets)
  ) {
    throw new ParcelError('INVALID_MANIFEST');
  }
  if (m.items.length > MAX_PARCEL_ITEMS) {
    throw new ParcelError('TOO_MANY_ENTRIES');
  }
  if (m.presets.length > MAX_PARCEL_PRESETS) {
    throw new ParcelError('INVALID_MANIFEST', 'TOO_MANY_PRESETS');
  }
  const items = m.items.map(validateMediaMeta);
  const seenIds = new Set<string>();
  const seenEntries = new Set<string>();
  for (const item of items) {
    if (seenIds.has(item.id)) {
      throw new ParcelError('UNSAFE_ZIP_ENTRY', `DUPLICATE_MEDIA_ID:${item.id}`);
    }
    if (seenEntries.has(item.entryName)) {
      throw new ParcelError('UNSAFE_ZIP_ENTRY', `DUPLICATE:${item.entryName}`);
    }
    seenIds.add(item.id);
    seenEntries.add(item.entryName);
  }
  const presets = m.presets.map(validatePreset);
  return {
    manifest: {
      version: 1,
      kind: m.kind,
      exportedAt: m.exportedAt,
      myName: m.myName,
      partnerName: m.partnerName,
    },
    itemsRaw: m.items,
    presetsRaw: m.presets,
    items,
    presets,
  };
}

function encryptParcelZip(
  zipBytes: Uint8Array,
  password: string,
  fields: {
    createdAt: number;
    kind: ParcelKind;
    itemCount: number;
    presetCount: number;
  },
  iterations: number
): Uint8Array {
  const encoder = new TextEncoder();
  const saltHex = QuickCrypto.randomBytes(PARCEL_SALT_BYTES).toString('hex');
  const ivHex = QuickCrypto.randomBytes(PARCEL_IV_BYTES).toString('hex');
  const key = deriveParcelKey(password, saltHex, iterations);

  const header: ParcelHeader = {
    format: 'arsh-parcel',
    version: 1,
    kdf: 'PBKDF2-HMAC-SHA256',
    iterations,
    saltHex,
    ivHex,
    cipher: 'AES-256-GCM',
    createdAt: fields.createdAt,
    kind: fields.kind,
    itemCount: fields.itemCount,
    presetCount: fields.presetCount,
  };
  const headerBytes = encoder.encode(JSON.stringify(header));
  if (headerBytes.byteLength > PARCEL_HEADER_MAX_BYTES) {
    throw new ParcelError('INVALID_HEADER');
  }
  const aad = new Uint8Array(PARCEL_MAGIC_BYTES.byteLength + 4 + headerBytes.byteLength);
  aad.set(PARCEL_MAGIC_BYTES, 0);
  aad.set(writeUint32BE(headerBytes.byteLength), PARCEL_MAGIC_BYTES.byteLength);
  aad.set(headerBytes, PARCEL_MAGIC_BYTES.byteLength + 4);

  const cipher = QuickCrypto.createCipheriv('aes-256-gcm', key, Buf.from(ivHex, 'hex'));
  cipher.setAAD(Buf.from(aad));
  const encrypted = Buf.concat([cipher.update(Buf.from(zipBytes)), cipher.final()]);
  const tag = cipher.getAuthTag();
  const out = new Uint8Array(aad.byteLength + encrypted.byteLength + tag.byteLength);
  out.set(aad, 0);
  out.set(encrypted, aad.byteLength);
  out.set(tag, aad.byteLength + encrypted.byteLength);
  return out;
}

/** Build encrypted `.arsh` parcel bytes from validated metadata + media bytes. */
export function createParcel(
  payload: ParcelPayload,
  password: string,
  options: { iterations?: number; now?: number } = {}
): Uint8Array {
  if (password.length < MIN_PASSWORD_CHARS) {
    throw new ParcelError('PASSWORD_TOO_SHORT');
  }
  const validated = validateManifestShape(payload.manifest);
  const manifest: ParcelManifest = {
    ...validated.manifest,
    items: validated.items,
    presets: validated.presets,
  };
  if (payload.files.size !== manifest.items.length) {
    throw new ParcelError('INVALID_MANIFEST', 'MEDIA_FILES_COUNT_MISMATCH');
  }
  let totalBytes = 0;
  const entries: Record<string, Uint8Array> = {};
  for (const item of manifest.items) {
    const bytes = payload.files.get(item.entryName);
    if (!bytes) throw new ParcelError('MISSING_REQUIRED_ENTRY', item.entryName);
    if (bytes.byteLength !== item.fileSizeBytes) {
      throw new ParcelError('SIZE_MISMATCH', item.entryName);
    }
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_MEDIA_FILE_BYTES) {
      throw new ParcelError('ENTRY_TOO_LARGE', item.entryName);
    }
    const sniffed = sniffMediaExtension(bytes);
    if (!sniffed || sniffed !== item.extension) {
      throw new ParcelError('UNSUPPORTED_MEDIA', item.entryName);
    }
    if (sha256Hex(bytes) !== item.checksumSha256) {
      throw new ParcelError('CHECKSUM_MISMATCH', item.entryName);
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_MEDIA_TOTAL_BYTES) {
      throw new ParcelError('ZIP_BOMB_LIMIT');
    }
    entries[item.entryName] = bytes;
  }
  const manifestBytes = new TextEncoder().encode(JSON.stringify(manifest));
  if (manifestBytes.byteLength > MAX_PARCEL_MANIFEST_BYTES) {
    throw new ParcelError('ENTRY_TOO_LARGE', 'manifest.json');
  }
  entries['manifest.json'] = manifestBytes;
  if (Object.keys(entries).length > MAX_PARCEL_ENTRIES) {
    throw new ParcelError('TOO_MANY_ENTRIES');
  }

  const iterations = options.iterations ?? DEFAULT_PARCEL_PBKDF2_ITERATIONS;
  const now = options.now ?? Date.now();
  const zipBytes = zipSync(entries, { level: 6 });
  return encryptParcelZip(
    zipBytes,
    password,
    {
      createdAt: now,
      kind: manifest.kind,
      itemCount: manifest.items.length,
      presetCount: manifest.presets.length,
    },
    iterations
  );
}

/** Step 1: parse + validate header bounds BEFORE deriving the key. */
export function parseParcelHeader(raw: Uint8Array): {
  header: ParcelHeader;
  aad: Uint8Array;
  ciphertext: Uint8Array;
  authTag: Uint8Array;
} {
  const magicLen = PARCEL_MAGIC_BYTES.byteLength;
  if (raw.byteLength < magicLen + 4 + PARCEL_GCM_TAG_BYTES) {
    throw new ParcelError('INVALID_MAGIC');
  }
  const decoder = new TextDecoder();
  if (decoder.decode(raw.subarray(0, magicLen)) !== PARCEL_MAGIC) {
    throw new ParcelError('INVALID_MAGIC');
  }
  const headerLen = readUint32BE(raw, magicLen);
  if (
    headerLen < 2 ||
    headerLen > PARCEL_HEADER_MAX_BYTES ||
    raw.byteLength < magicLen + 4 + headerLen + PARCEL_GCM_TAG_BYTES
  ) {
    throw new ParcelError('INVALID_HEADER');
  }
  const aad = raw.subarray(0, magicLen + 4 + headerLen);
  let header: ParcelHeader;
  try {
    header = JSON.parse(
      decoder.decode(raw.subarray(magicLen + 4, magicLen + 4 + headerLen))
    ) as ParcelHeader;
  } catch {
    throw new ParcelError('INVALID_HEADER');
  }
  if (
    !header ||
    typeof header !== 'object' ||
    header.format !== 'arsh-parcel' ||
    header.version !== 1 ||
    header.kdf !== 'PBKDF2-HMAC-SHA256' ||
    header.cipher !== 'AES-256-GCM' ||
    typeof header.saltHex !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(header.saltHex) ||
    typeof header.ivHex !== 'string' ||
    !/^[0-9a-f]{24}$/i.test(header.ivHex) ||
    typeof header.createdAt !== 'number' ||
    !Number.isFinite(header.createdAt) ||
    !isParcelKind(header.kind) ||
    !Number.isInteger(header.itemCount) ||
    header.itemCount < 0 ||
    header.itemCount > MAX_PARCEL_ITEMS ||
    !Number.isInteger(header.presetCount) ||
    header.presetCount < 0 ||
    header.presetCount > MAX_PARCEL_PRESETS
  ) {
    throw new ParcelError('INVALID_HEADER');
  }
  if (
    !Number.isInteger(header.iterations) ||
    header.iterations < MIN_PBKDF2_ITERATIONS ||
    header.iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new ParcelError('UNSUPPORTED_KDF_PARAMS');
  }
  const bodyStart = magicLen + 4 + headerLen;
  const tagStart = raw.byteLength - PARCEL_GCM_TAG_BYTES;
  return {
    header,
    aad,
    ciphertext: raw.subarray(bodyStart, tagStart),
    authTag: raw.subarray(tagStart),
  };
}

function isAllowedParcelEntry(
  name: string
): { kind: 'manifest' } | { kind: 'media'; id: string; entryName: string } | null {
  if (
    typeof name !== 'string' ||
    !name ||
    name.includes('..') ||
    name.startsWith('/') ||
    name.includes('\\') ||
    name.includes('\0')
  ) {
    return null;
  }
  if (name === 'manifest.json') return { kind: 'manifest' };
  if (!name.startsWith(MEDIA_RELATIVE_PREFIX)) return null;
  const parsed = parseMediaRelativePath(name);
  if (!parsed) return null;
  return { kind: 'media', id: parsed.id, entryName: parsed.relativePath };
}

function scanParcelZipCentralDirectory(zip: Uint8Array): {
  totalDeclaredBytes: number;
  entryCount: number;
} {
  const len = zip.byteLength;
  let eocd = -1;
  const minPos = Math.max(0, len - 22 - 65_535);
  for (let i = len - 22; i >= minPos; i--) {
    if (readU32LE(zip, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ParcelError('INVALID_HEADER', 'ZIP_EOCD_MISSING');
  const totalEntries = readU16LE(zip, eocd + 10);
  const cdSize = readU32LE(zip, eocd + 12);
  const cdOffset = readU32LE(zip, eocd + 16);
  if (
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    cdOffset + cdSize > len
  ) {
    throw new ParcelError('INVALID_HEADER', 'ZIP_CENTRAL_DIRECTORY_INVALID');
  }
  if (totalEntries > MAX_PARCEL_ENTRIES) {
    throw new ParcelError('TOO_MANY_ENTRIES');
  }

  const decoder = new TextDecoder();
  const seenNames = new Set<string>();
  const seenIds = new Set<string>();
  let totalDeclaredBytes = 0;
  let pos = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdOffset + cdSize || readU32LE(zip, pos) !== 0x02014b50) {
      throw new ParcelError('INVALID_HEADER', 'ZIP_CENTRAL_ENTRY_INVALID');
    }
    const flags = readU16LE(zip, pos + 8);
    const method = readU16LE(zip, pos + 10);
    const compSize = readU32LE(zip, pos + 20);
    const uncompSize = readU32LE(zip, pos + 24);
    const nameLen = readU16LE(zip, pos + 28);
    const extraLen = readU16LE(zip, pos + 30);
    const commentLen = readU16LE(zip, pos + 32);
    const attrs = readU32LE(zip, pos + 38);
    const nameStart = pos + 46;
    if (nameStart + nameLen > cdOffset + cdSize) {
      throw new ParcelError('INVALID_HEADER', 'ZIP_CENTRAL_NAME_INVALID');
    }
    const name = decoder.decode(zip.subarray(nameStart, nameStart + nameLen));
    if ((flags & 0x0001) !== 0) {
      throw new ParcelError('UNSAFE_ZIP_ENTRY', 'ENCRYPTED_ENTRY');
    }
    if (method !== 0 && method !== 8) {
      throw new ParcelError('UNSAFE_ZIP_ENTRY', `UNSUPPORTED_METHOD:${method}`);
    }
    if (compSize === 0xffffffff || uncompSize === 0xffffffff) {
      throw new ParcelError('INVALID_HEADER', 'ZIP64_UNSUPPORTED');
    }
    const unixType = (attrs >>> 16) & 0o170000;
    if (unixType !== 0 && unixType !== 0o100000) {
      throw new ParcelError('UNSAFE_ZIP_ENTRY', `NON_REGULAR_ENTRY:${name}`);
    }
    const check = isAllowedParcelEntry(name);
    if (!check) throw new ParcelError('UNSAFE_ZIP_ENTRY', name);
    if (seenNames.has(name)) throw new ParcelError('UNSAFE_ZIP_ENTRY', `DUPLICATE:${name}`);
    seenNames.add(name);
    if (check.kind === 'media') {
      if (seenIds.has(check.id)) {
        throw new ParcelError('UNSAFE_ZIP_ENTRY', `DUPLICATE_MEDIA:${check.id}`);
      }
      seenIds.add(check.id);
      if (uncompSize > MAX_MEDIA_FILE_BYTES) {
        throw new ParcelError('ENTRY_TOO_LARGE', name);
      }
    } else if (uncompSize > MAX_PARCEL_MANIFEST_BYTES) {
      throw new ParcelError('ENTRY_TOO_LARGE', name);
    }
    totalDeclaredBytes += uncompSize;
    pos = nameStart + nameLen + extraLen + commentLen;
  }
  if (pos > cdOffset + cdSize) {
    throw new ParcelError('INVALID_HEADER', 'ZIP_CENTRAL_DIRECTORY_OVERFLOW');
  }
  return { totalDeclaredBytes, entryCount: totalEntries };
}

function concatParts(parts: Uint8Array[] | undefined): Uint8Array | null {
  if (!parts) return null;
  let size = 0;
  for (const p of parts) size += p.byteLength;
  const out = new Uint8Array(size);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

/** Step 2: decrypt + bounded ZIP extraction + full manifest/media validation. */
export function decryptAndExtractParcel(
  raw: Uint8Array,
  password: string,
  freeDiskBytes: number
): { header: ParcelHeader; payload: ParcelPayload } {
  const { header, aad, ciphertext, authTag } = parseParcelHeader(raw);
  if (password.length < MIN_PASSWORD_CHARS) {
    throw new ParcelError('PASSWORD_TOO_SHORT');
  }
  const key = deriveParcelKey(password, header.saltHex, header.iterations);

  let zipPlain: Uint8Array;
  try {
    const decipher = QuickCrypto.createDecipheriv(
      'aes-256-gcm',
      key,
      Buf.from(header.ivHex, 'hex')
    );
    decipher.setAAD(Buf.from(aad));
    decipher.setAuthTag(Buf.from(authTag));
    zipPlain = new Uint8Array(
      Buf.concat([decipher.update(Buf.from(ciphertext)), decipher.final()])
    );
  } catch {
    throw new ParcelError('DECRYPTION_FAILED');
  }

  const diskCap =
    Number.isFinite(freeDiskBytes) && freeDiskBytes > PARCEL_FREE_DISK_RESERVE_BYTES
      ? freeDiskBytes - PARCEL_FREE_DISK_RESERVE_BYTES
      : 0;
  const totalCap = Math.min(MAX_MEDIA_TOTAL_BYTES, Math.max(0, diskCap));
  const central = scanParcelZipCentralDirectory(zipPlain);
  if (central.totalDeclaredBytes > totalCap) {
    throw new ParcelError('ZIP_BOMB_LIMIT');
  }

  let totalDecompressed = 0;
  const manifestChunks: Uint8Array[] = [];
  let manifestSeen = false;
  const mediaChunks = new Map<string, Uint8Array[]>();
  const seenEntries = new Set<string>();
  const entrySizes = new Map<string, number>();
  let fatalError: ParcelError | null = null;

  const unzipper = new Unzip((file) => {
    if (fatalError) return;
    if (seenEntries.has(file.name)) {
      fatalError = new ParcelError('UNSAFE_ZIP_ENTRY', `DUPLICATE:${file.name}`);
      return;
    }
    seenEntries.add(file.name);
    const check = isAllowedParcelEntry(file.name);
    if (!check) {
      fatalError = new ParcelError('UNSAFE_ZIP_ENTRY', file.name);
      return;
    }
    if (check.kind === 'manifest') {
      if (manifestSeen) {
        fatalError = new ParcelError('UNSAFE_ZIP_ENTRY', 'DUPLICATE_MANIFEST');
        return;
      }
      manifestSeen = true;
    }
    const chunks = check.kind === 'manifest' ? manifestChunks : [];
    if (check.kind === 'media') mediaChunks.set(file.name, chunks);
    const perEntryCap =
      check.kind === 'manifest' ? MAX_PARCEL_MANIFEST_BYTES : MAX_MEDIA_FILE_BYTES;
    entrySizes.set(file.name, 0);

    file.ondata = (err, data) => {
      if (fatalError) return;
      if (err) {
        fatalError = new ParcelError('INVALID_HEADER', err.message);
        return;
      }
      if (!data || data.byteLength === 0) return;
      const nextEntry = (entrySizes.get(file.name) ?? 0) + data.byteLength;
      totalDecompressed += data.byteLength;
      if (nextEntry > perEntryCap) {
        fatalError = new ParcelError('ENTRY_TOO_LARGE', file.name);
        return;
      }
      if (totalDecompressed > totalCap) {
        fatalError = new ParcelError('ZIP_BOMB_LIMIT');
        return;
      }
      entrySizes.set(file.name, nextEntry);
      chunks.push(data);
    };
    file.start();
  });
  unzipper.register(UnzipInflate);
  const CHUNK = 64 * 1024;
  try {
    for (let i = 0; i < zipPlain.byteLength; i += CHUNK) {
      unzipper.push(
        zipPlain.subarray(i, Math.min(i + CHUNK, zipPlain.byteLength)),
        i + CHUNK >= zipPlain.byteLength
      );
      if (fatalError) throw fatalError;
    }
  } catch (err) {
    if (err instanceof ParcelError) throw err;
    throw new ParcelError(
      'INVALID_HEADER',
      err instanceof Error ? err.message : 'ZIP_ERROR'
    );
  }
  if (fatalError) throw fatalError;
  if (!manifestSeen) throw new ParcelError('MISSING_REQUIRED_ENTRY', 'manifest.json');

  const manifestRaw = concatParts(manifestChunks);
  if (!manifestRaw) throw new ParcelError('MISSING_REQUIRED_ENTRY', 'manifest.json');
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder().decode(manifestRaw));
  } catch {
    throw new ParcelError('INVALID_MANIFEST', 'INVALID_JSON');
  }
  const validated = validateManifestShape(parsedJson);
  if (
    validated.manifest.kind !== header.kind ||
    validated.items.length !== header.itemCount ||
    validated.presets.length !== header.presetCount
  ) {
    throw new ParcelError('INVALID_MANIFEST', 'HEADER_MANIFEST_MISMATCH');
  }

  const files = new Map<string, Uint8Array>();
  const expectedEntries = new Set<string>();
  for (const item of validated.items) {
    expectedEntries.add(item.entryName);
    const parts = mediaChunks.get(item.entryName);
    if (!parts) {
      throw new ParcelError('MISSING_REQUIRED_ENTRY', item.entryName);
    }
    const bytes = concatParts(parts);
    if (!bytes) throw new ParcelError('MISSING_REQUIRED_ENTRY', item.entryName);
    if (bytes.byteLength !== item.fileSizeBytes) {
      throw new ParcelError('SIZE_MISMATCH', item.entryName);
    }
    const sniffed = sniffMediaExtension(bytes);
    if (!sniffed || sniffed !== item.extension) {
      throw new ParcelError('UNSUPPORTED_MEDIA', item.entryName);
    }
    if (sha256Hex(bytes) !== item.checksumSha256) {
      throw new ParcelError('CHECKSUM_MISMATCH', item.entryName);
    }
    files.set(item.entryName, bytes);
  }
  for (const entryName of mediaChunks.keys()) {
    if (!expectedEntries.has(entryName)) {
      throw new ParcelError('UNSAFE_ZIP_ENTRY', `UNREFERENCED_MEDIA:${entryName}`);
    }
  }

  const manifest: ParcelManifest = {
    ...validated.manifest,
    items: validated.items,
    presets: validated.presets,
  };
  return { header, payload: { manifest, files } };
}
