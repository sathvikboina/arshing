// Phase 3 §10.1: self-describing ARSH1 .arshbak container.
// [ "ARSH1" (5B) ][ headerLenBE (4B) ][ headerJson ][ AES-256-GCM ciphertext ][ 16B tag ]
// Magic + headerLen + headerJson are authenticated as GCM AAD so flipping any
// bit of iterations/salt/version fails authentication before decryption.
import QuickCrypto from 'react-native-quick-crypto';
import { Unzip, UnzipInflate, zipSync } from 'fflate';
import { isSafeUuidV4 } from '../utils/protocol';
import {
  MAX_AUDIO_FILE_BYTES,
  MOOD_TAGS,
  TIME_OF_DAY_TAGS,
  type MoodTag,
  type TimeOfDayTag,
} from '../types/models';

const Buf = QuickCrypto.Buffer;

export const ARSHBAK_MAGIC = 'ARSH1';
export const ARSHBAK_MAGIC_BYTES = new TextEncoder().encode(ARSHBAK_MAGIC); // 5 bytes
export const MAX_HEADER_BYTES = 4_096;
export const GCM_TAG_BYTES = 16;
export const GCM_IV_BYTES = 12;
export const KDF_SALT_BYTES = 32;

// Locked NIST SP 800-132 / V1 policy bounds
export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
export const MIN_PBKDF2_ITERATIONS = 310_000;
export const MAX_PBKDF2_ITERATIONS = 2_000_000;
export const MIN_PASSWORD_CHARS = 10;

// ZIP allowlist & bomb limits
export const MAX_JSON_ENTRY_BYTES = 16 * 1024 * 1024; // 16 MB each
export const MAX_TOTAL_DECOMPRESSED_BYTES = 512 * 1024 * 1024; // 512 MB cap
export const FREE_DISK_RESERVE_BYTES = 50 * 1024 * 1024; // leave >= 50 MB free
export const MAX_AUDIO_ENTRIES = 10_000;
export const TOMBSTONE_LEDGER_THRESHOLD = 50_000;

export interface ArshbakHeader {
  format: 'arshbak';
  version: 1;
  kdf: 'PBKDF2-HMAC-SHA256';
  iterations: number;
  saltHex: string;
  ivHex: string;
  cipher: 'AES-256-GCM';
  createdAt: number;
  clipCount: number;
  tombstoneCount: number;
  hasLedgerSplit: boolean;
}

export interface BackupClip {
  id: string;
  direction: 'sent' | 'received';
  audio_state: 'present' | 'reclaimed' | 'missing';
  file_size_bytes: number;
  duration_ms: number;
  checksum_sha256: string;
  context_tag: string;
  memory_note: string | null;
  created_at: number;
  delivered_at: number | null;
  received_at: number | null;
  is_favorite: 0 | 1;
  played_count: number;
  last_played_at: number | null;
  /** Phase 2 keep metadata (optional so older backups stay readable). */
  mood_tag?: MoodTag;
  time_of_day_tag?: TimeOfDayTag;
  is_clip_locked?: 0 | 1;
}

export interface BackupPayload {
  manifest: {
    version: 1;
    exportedAt: number;
    myName: string;
    partnerName: string;
    pairingVersion: number;
  };
  clips: BackupClip[];
  tombstones: Array<{ id: string; deleted_at: number }>;
  /** Keyed by clip UUIDv4 -> raw .m4a bytes (strictly <= 262,144 B each). */
  audioFiles: Map<string, Uint8Array>;
}

export type ArshbakErrorCode =
  | 'PASSWORD_TOO_SHORT'
  | 'INVALID_MAGIC'
  | 'INVALID_HEADER'
  | 'UNSUPPORTED_KDF_PARAMS'
  | 'DECRYPTION_FAILED'
  | 'UNSAFE_ZIP_ENTRY'
  | 'ZIP_BOMB_LIMIT'
  | 'ENTRY_TOO_LARGE'
  | 'TOO_MANY_ENTRIES'
  | 'MISSING_REQUIRED_ENTRY';

export class ArshbakError extends Error {
  constructor(
    public readonly code: ArshbakErrorCode,
    message?: string
  ) {
    super(message ?? code);
    this.name = 'ArshbakError';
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

// ZIP little-endian helpers (central directory pre-scan)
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

export function deriveBackupKey(
  password: string,
  saltHex: string,
  iterations: number
): Uint8Array {
  if (
    !Number.isInteger(iterations) ||
    iterations < MIN_PBKDF2_ITERATIONS ||
    iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new ArshbakError(
      'UNSUPPORTED_KDF_PARAMS',
      `Iterations ${iterations} outside [${MIN_PBKDF2_ITERATIONS}, ${MAX_PBKDF2_ITERATIONS}]`
    );
  }
  return QuickCrypto.pbkdf2Sync(
    Buf.from(password, 'utf8'),
    Buf.from(saltHex, 'hex'),
    iterations,
    32,
    'sha256'
  );
}

/** Benchmark helper for Phase 3 hardware test on slowest Android CPU. */
export function benchmarkPbkdf2(iterations = DEFAULT_PBKDF2_ITERATIONS): {
  iterations: number;
  elapsedMs: number;
} {
  const saltHex = QuickCrypto.randomBytes(KDF_SALT_BYTES).toString('hex');
  const start = Date.now();
  deriveBackupKey('benchmark-password-123', saltHex, iterations);
  return { iterations, elapsedMs: Date.now() - start };
}

const UUID_AUDIO_ENTRY_RE =
  /^audio\/([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.m4a$/i;

function isAllowedZipPath(
  name: string
): { kind: 'json'; key: string } | { kind: 'audio'; clipId: string } | null {
  if (
    !name ||
    name.includes('..') ||
    name.startsWith('/') ||
    name.includes('\\') ||
    name.includes('\0')
  ) {
    return null;
  }
  if (
    name === 'manifest.json' ||
    name === 'clips.json' ||
    name === 'tombstones.json' ||
    name === 'tombstones_ledger.json'
  ) {
    return { kind: 'json', key: name };
  }
  const m = UUID_AUDIO_ENTRY_RE.exec(name);
  if (m && isSafeUuidV4(m[1])) {
    return { kind: 'audio', clipId: m[1].toLowerCase() };
  }
  return null;
}

/**
 * Central-directory pre-scan: fflate's streaming Unzip only parses local
 * headers (which do not carry POSIX mode bits). We inspect the central
 * directory first to reject path traversal, symlinks/directories/special
 * files, encrypted entries, duplicate names and unsupported compression
 * methods before a single byte is decompressed.
 */
function scanZipCentralDirectory(
  zip: Uint8Array
): { totalDeclaredBytes: number; entryCount: number } {
  const len = zip.byteLength;
  let eocd = -1;
  const minPos = Math.max(0, len - 22 - 65_535);
  for (let i = len - 22; i >= minPos; i--) {
    if (readU32LE(zip, i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new ArshbakError('INVALID_HEADER', 'ZIP_EOCD_MISSING');

  const totalEntries = readU16LE(zip, eocd + 10);
  const cdSize = readU32LE(zip, eocd + 12);
  const cdOffset = readU32LE(zip, eocd + 16);
  if (
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff ||
    cdOffset + cdSize > len
  ) {
    throw new ArshbakError('INVALID_HEADER', 'ZIP_CENTRAL_DIRECTORY_INVALID');
  }

  const decoder = new TextDecoder();
  const seenNames = new Set<string>();
  const seenAudioIds = new Set<string>();
  let totalDeclaredBytes = 0;
  let audioEntries = 0;
  let pos = cdOffset;

  for (let i = 0; i < totalEntries; i++) {
    if (pos + 46 > cdOffset + cdSize || readU32LE(zip, pos) !== 0x02014b50) {
      throw new ArshbakError('INVALID_HEADER', 'ZIP_CENTRAL_ENTRY_INVALID');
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
      throw new ArshbakError('INVALID_HEADER', 'ZIP_CENTRAL_NAME_INVALID');
    }
    const name = decoder.decode(zip.subarray(nameStart, nameStart + nameLen));

    if ((flags & 0x0001) !== 0) {
      throw new ArshbakError('UNSAFE_ZIP_ENTRY', 'ENCRYPTED_ENTRY');
    }
    if (method !== 0 && method !== 8) {
      throw new ArshbakError('UNSAFE_ZIP_ENTRY', `UNSUPPORTED_METHOD:${method}`);
    }
    if (compSize === 0xffffffff || uncompSize === 0xffffffff) {
      throw new ArshbakError('INVALID_HEADER', 'ZIP64_UNSUPPORTED');
    }
    // POSIX st_mode lives in the top 16 bits. Reject symlinks (0o120000),
    // directories (0o040000), FIFOs/devices — only regular files (or unset
    // mode from Windows-created ZIPs) are allowed.
    const unixType = (attrs >>> 16) & 0o170000;
    if (unixType !== 0 && unixType !== 0o100000) {
      throw new ArshbakError('UNSAFE_ZIP_ENTRY', `NON_REGULAR_ENTRY:${name}`);
    }

    const check = isAllowedZipPath(name);
    if (!check) throw new ArshbakError('UNSAFE_ZIP_ENTRY', name);
    if (seenNames.has(name)) throw new ArshbakError('UNSAFE_ZIP_ENTRY', `DUPLICATE:${name}`);
    seenNames.add(name);

    if (check.kind === 'audio') {
      if (seenAudioIds.has(check.clipId)) {
        throw new ArshbakError('UNSAFE_ZIP_ENTRY', `DUPLICATE_AUDIO:${check.clipId}`);
      }
      seenAudioIds.add(check.clipId);
      audioEntries += 1;
      if (audioEntries > MAX_AUDIO_ENTRIES) {
        throw new ArshbakError('TOO_MANY_ENTRIES');
      }
      if (uncompSize > MAX_AUDIO_FILE_BYTES) {
        throw new ArshbakError('ENTRY_TOO_LARGE', name);
      }
    } else if (uncompSize > MAX_JSON_ENTRY_BYTES) {
      throw new ArshbakError('ENTRY_TOO_LARGE', name);
    }
    totalDeclaredBytes += uncompSize;
    pos = nameStart + nameLen + extraLen + commentLen;
  }
  if (pos > cdOffset + cdSize) {
    throw new ArshbakError('INVALID_HEADER', 'ZIP_CENTRAL_DIRECTORY_OVERFLOW');
  }
  return { totalDeclaredBytes, entryCount: totalEntries };
}

function validateBackupPayloadShape(
  manifest: unknown,
  clips: unknown,
  tombstones: unknown
): void {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new ArshbakError('INVALID_HEADER', 'INVALID_MANIFEST_JSON');
  }
  if (!Array.isArray(clips)) throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIPS_JSON');
  if (!Array.isArray(tombstones)) {
    throw new ArshbakError('INVALID_HEADER', 'INVALID_TOMBSTONES_JSON');
  }
  for (const c of clips) {
    if (!c || typeof c !== 'object') {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIP_ROW');
    }
    const row = c as Record<string, unknown>;
    if (typeof row.id !== 'string' || !isSafeUuidV4(row.id)) {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIP_ID');
    }
    if (row.direction !== 'sent' && row.direction !== 'received') {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIP_DIRECTION');
    }
    if (
      row.audio_state !== 'present' &&
      row.audio_state !== 'reclaimed' &&
      row.audio_state !== 'missing'
    ) {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIP_AUDIO_STATE');
    }
    if (
      typeof row.file_size_bytes !== 'number' ||
      !Number.isInteger(row.file_size_bytes) ||
      row.file_size_bytes < 1 ||
      row.file_size_bytes > MAX_AUDIO_FILE_BYTES
    ) {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIP_SIZE');
    }
    if (
      typeof row.duration_ms !== 'number' ||
      !Number.isInteger(row.duration_ms) ||
      row.duration_ms < 500 ||
      row.duration_ms > 8_500
    ) {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIP_DURATION');
    }
    if (typeof row.checksum_sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(row.checksum_sha256)) {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIP_CHECKSUM');
    }
    if (typeof row.context_tag !== 'string' || row.context_tag.length > 64) {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIP_TAG');
    }
    if (
      row.memory_note !== null &&
      (typeof row.memory_note !== 'string' || row.memory_note.length > 120)
    ) {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIP_NOTE');
    }
    if (typeof row.created_at !== 'number' || !Number.isFinite(row.created_at)) {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIP_CREATED_AT');
    }
    if (
      typeof row.played_count !== 'number' ||
      !Number.isInteger(row.played_count) ||
      row.played_count < 0
    ) {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIP_PLAYED_COUNT');
    }
    if (
      row.mood_tag !== undefined &&
      (typeof row.mood_tag !== 'string' ||
        !(MOOD_TAGS as readonly string[]).includes(row.mood_tag))
    ) {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIP_MOOD');
    }
    if (
      row.time_of_day_tag !== undefined &&
      (typeof row.time_of_day_tag !== 'string' ||
        !(TIME_OF_DAY_TAGS as readonly string[]).includes(row.time_of_day_tag))
    ) {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIP_TIME_OF_DAY');
    }
    if (
      row.is_clip_locked !== undefined &&
      row.is_clip_locked !== 0 &&
      row.is_clip_locked !== 1
    ) {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_CLIP_LOCK');
    }
  }
  for (const t of tombstones) {
    if (!t || typeof t !== 'object') {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_TOMBSTONE_ROW');
    }
    const row = t as Record<string, unknown>;
    if (
      typeof row.id !== 'string' ||
      !isSafeUuidV4(row.id) ||
      typeof row.deleted_at !== 'number' ||
      !Number.isFinite(row.deleted_at)
    ) {
      throw new ArshbakError('INVALID_HEADER', 'INVALID_TOMBSTONE_ROW');
    }
  }
}

function encryptZipBytes(
  zipBytes: Uint8Array,
  password: string,
  headerFields: {
    createdAt: number;
    clipCount: number;
    tombstoneCount: number;
    hasLedgerSplit: boolean;
  },
  iterations: number
): Uint8Array {
  const encoder = new TextEncoder();
  const saltHex = QuickCrypto.randomBytes(KDF_SALT_BYTES).toString('hex');
  const ivHex = QuickCrypto.randomBytes(GCM_IV_BYTES).toString('hex');
  const key = deriveBackupKey(password, saltHex, iterations);

  const header: ArshbakHeader = {
    format: 'arshbak',
    version: 1,
    kdf: 'PBKDF2-HMAC-SHA256',
    iterations,
    saltHex,
    ivHex,
    cipher: 'AES-256-GCM',
    createdAt: headerFields.createdAt,
    clipCount: headerFields.clipCount,
    tombstoneCount: headerFields.tombstoneCount,
    hasLedgerSplit: headerFields.hasLedgerSplit,
  };
  const headerBytes = encoder.encode(JSON.stringify(header));
  if (headerBytes.byteLength > MAX_HEADER_BYTES) {
    throw new ArshbakError('INVALID_HEADER');
  }

  // AAD = magic (5B) + headerLenBE (4B) + headerJson
  const aad = new Uint8Array(5 + 4 + headerBytes.byteLength);
  aad.set(ARSHBAK_MAGIC_BYTES, 0);
  aad.set(writeUint32BE(headerBytes.byteLength), 5);
  aad.set(headerBytes, 9);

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

/** Build encrypted .arshbak bytes. */
export function createArshbak(
  payload: BackupPayload,
  password: string,
  options: { iterations?: number; now?: number } = {}
): Uint8Array {
  if (password.length < MIN_PASSWORD_CHARS) {
    throw new ArshbakError('PASSWORD_TOO_SHORT');
  }
  if (payload.audioFiles.size > MAX_AUDIO_ENTRIES) {
    throw new ArshbakError('TOO_MANY_ENTRIES');
  }

  const iterations = options.iterations ?? DEFAULT_PBKDF2_ITERATIONS;
  const now = options.now ?? Date.now();
  const encoder = new TextEncoder();

  // Pack ZIP with strict allowlist. Above 50k tombstones, split into tombstones_ledger.json.
  const entries: Record<string, Uint8Array> = {
    'manifest.json': encoder.encode(JSON.stringify(payload.manifest)),
    'clips.json': encoder.encode(JSON.stringify(payload.clips)),
  };
  if (entries['manifest.json'].byteLength > MAX_JSON_ENTRY_BYTES) {
    throw new ArshbakError('ENTRY_TOO_LARGE', 'manifest.json');
  }
  if (entries['clips.json'].byteLength > MAX_JSON_ENTRY_BYTES) {
    throw new ArshbakError('ENTRY_TOO_LARGE', 'clips.json');
  }

  let hasLedgerSplit = false;
  if (payload.tombstones.length > TOMBSTONE_LEDGER_THRESHOLD) {
    hasLedgerSplit = true;
    const ledgerBytes = encoder.encode(JSON.stringify(payload.tombstones));
    if (ledgerBytes.byteLength > MAX_JSON_ENTRY_BYTES) {
      throw new ArshbakError('ENTRY_TOO_LARGE', 'tombstones_ledger.json exceeds 16 MB cap');
    }
    entries['tombstones.json'] = encoder.encode('[]');
    entries['tombstones_ledger.json'] = ledgerBytes;
  } else {
    const tombBytes = encoder.encode(JSON.stringify(payload.tombstones));
    if (tombBytes.byteLength > MAX_JSON_ENTRY_BYTES) {
      throw new ArshbakError('ENTRY_TOO_LARGE', 'tombstones.json exceeds 16 MB cap');
    }
    entries['tombstones.json'] = tombBytes;
  }

  for (const [id, bytes] of payload.audioFiles) {
    if (!isSafeUuidV4(id)) throw new ArshbakError('UNSAFE_ZIP_ENTRY', id);
    if (bytes.byteLength < 1 || bytes.byteLength > MAX_AUDIO_FILE_BYTES) {
      throw new ArshbakError('ENTRY_TOO_LARGE', `audio/${id}.m4a`);
    }
    entries[`audio/${id}.m4a`] = bytes;
  }

  const zipBytes = zipSync(entries, { level: 6 });
  return encryptZipBytes(
    zipBytes,
    password,
    {
      createdAt: now,
      clipCount: payload.clips.length,
      tombstoneCount: payload.tombstones.length,
      hasLedgerSplit,
    },
    iterations
  );
}

/** Step 1: Parse & validate header bounds BEFORE deriving key or allocating extraction buffers. */
export function parseArshbakHeader(raw: Uint8Array): {
  header: ArshbakHeader;
  aad: Uint8Array;
  ciphertext: Uint8Array;
  authTag: Uint8Array;
} {
  if (raw.byteLength < 9 + GCM_TAG_BYTES) {
    throw new ArshbakError('INVALID_MAGIC');
  }
  const magic = new TextDecoder().decode(raw.subarray(0, 5));
  if (magic !== ARSHBAK_MAGIC) {
    throw new ArshbakError('INVALID_MAGIC');
  }
  const headerLen = readUint32BE(raw, 5);
  if (
    headerLen < 2 ||
    headerLen > MAX_HEADER_BYTES ||
    raw.byteLength < 9 + headerLen + GCM_TAG_BYTES
  ) {
    throw new ArshbakError('INVALID_HEADER');
  }
  const aad = raw.subarray(0, 9 + headerLen);
  let header: ArshbakHeader;
  try {
    header = JSON.parse(
      new TextDecoder().decode(raw.subarray(9, 9 + headerLen))
    ) as ArshbakHeader;
  } catch {
    throw new ArshbakError('INVALID_HEADER');
  }
  if (
    !header ||
    typeof header !== 'object' ||
    header.format !== 'arshbak' ||
    header.version !== 1 ||
    header.kdf !== 'PBKDF2-HMAC-SHA256' ||
    header.cipher !== 'AES-256-GCM' ||
    typeof header.saltHex !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(header.saltHex) ||
    typeof header.ivHex !== 'string' ||
    !/^[0-9a-f]{24}$/i.test(header.ivHex) ||
    typeof header.createdAt !== 'number' ||
    !Number.isFinite(header.createdAt) ||
    typeof header.clipCount !== 'number' ||
    !Number.isInteger(header.clipCount) ||
    header.clipCount < 0 ||
    typeof header.tombstoneCount !== 'number' ||
    !Number.isInteger(header.tombstoneCount) ||
    header.tombstoneCount < 0 ||
    typeof header.hasLedgerSplit !== 'boolean'
  ) {
    throw new ArshbakError('INVALID_HEADER');
  }
  if (
    !Number.isInteger(header.iterations) ||
    header.iterations < MIN_PBKDF2_ITERATIONS ||
    header.iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new ArshbakError('UNSUPPORTED_KDF_PARAMS');
  }

  const bodyStart = 9 + headerLen;
  const tagStart = raw.byteLength - GCM_TAG_BYTES;
  return {
    header,
    aad,
    ciphertext: raw.subarray(bodyStart, tagStart),
    authTag: raw.subarray(tagStart),
  };
}

/** Step 2: Decrypt + streaming-bounded ZIP extraction with strict allowlist. */
export function decryptAndExtractArshbak(
  raw: Uint8Array,
  password: string,
  freeDiskBytes: number
): { header: ArshbakHeader; payload: BackupPayload } {
  const { header, aad, ciphertext, authTag } = parseArshbakHeader(raw);
  const key = deriveBackupKey(password, header.saltHex, header.iterations);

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
    throw new ArshbakError('DECRYPTION_FAILED');
  }

  const totalCap = Math.min(
    MAX_TOTAL_DECOMPRESSED_BYTES,
    Math.max(0, freeDiskBytes - FREE_DISK_RESERVE_BYTES)
  );
  // Validate central directory (allowlist, symlinks, duplicates, declared caps)
  // before decompression begins.
  const central = scanZipCentralDirectory(zipPlain);
  if (central.totalDeclaredBytes > totalCap) {
    throw new ArshbakError('ZIP_BOMB_LIMIT');
  }

  let totalDecompressed = 0;
  let audioCount = 0;

  const jsonChunks = new Map<string, Uint8Array[]>();
  const entrySizes = new Map<string, number>();
  const audioChunks = new Map<string, Uint8Array[]>();
  const seenEntries = new Set<string>();
  let fatalError: ArshbakError | null = null;

  const unzipper = new Unzip((file) => {
    if (fatalError) return;
    if (seenEntries.has(file.name)) {
      fatalError = new ArshbakError('UNSAFE_ZIP_ENTRY', `DUPLICATE:${file.name}`);
      return;
    }
    seenEntries.add(file.name);
    const check = isAllowedZipPath(file.name);
    if (!check) {
      fatalError = new ArshbakError('UNSAFE_ZIP_ENTRY', file.name);
      return;
    }
    if (check.kind === 'audio') {
      audioCount += 1;
      if (audioCount > MAX_AUDIO_ENTRIES) {
        fatalError = new ArshbakError('TOO_MANY_ENTRIES');
        return;
      }
    }

    const perEntryCap = check.kind === 'json' ? MAX_JSON_ENTRY_BYTES : MAX_AUDIO_FILE_BYTES;
    const chunks: Uint8Array[] = [];
    if (check.kind === 'json') jsonChunks.set(check.key, chunks);
    else audioChunks.set(check.clipId, chunks);
    entrySizes.set(file.name, 0);

    file.ondata = (err, data) => {
      if (fatalError) return;
      if (err) {
        fatalError = new ArshbakError('INVALID_HEADER', err.message);
        return;
      }
      if (!data || data.byteLength === 0) return;
      const nextEntry = (entrySizes.get(file.name) ?? 0) + data.byteLength;
      totalDecompressed += data.byteLength;
      if (nextEntry > perEntryCap) {
        fatalError = new ArshbakError('ENTRY_TOO_LARGE', file.name);
        return;
      }
      if (totalDecompressed > totalCap) {
        fatalError = new ArshbakError('ZIP_BOMB_LIMIT');
        return;
      }
      entrySizes.set(file.name, nextEntry);
      chunks.push(data);
    };
    file.start();
  });

  unzipper.register(UnzipInflate);
  // Push in chunks so fatalError aborts before exhausting RAM on bombs.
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
    if (err instanceof ArshbakError) throw err;
    throw new ArshbakError('INVALID_HEADER', err instanceof Error ? err.message : 'ZIP_ERROR');
  }
  if (fatalError) throw fatalError;

  const concat = (parts: Uint8Array[] | undefined): Uint8Array | null => {
    if (!parts) return null;
    const size = parts.reduce((acc, p) => acc + p.byteLength, 0);
    const out = new Uint8Array(size);
    let offset = 0;
    for (const p of parts) {
      out.set(p, offset);
      offset += p.byteLength;
    }
    return out;
  };

  const decoder = new TextDecoder();
  const manifestRaw = concat(jsonChunks.get('manifest.json'));
  const clipsRaw = concat(jsonChunks.get('clips.json'));
  const tombRaw = concat(jsonChunks.get('tombstones.json'));
  const ledgerRaw = concat(jsonChunks.get('tombstones_ledger.json'));
  if (
    !manifestRaw ||
    !clipsRaw ||
    (header.hasLedgerSplit ? !ledgerRaw : !tombRaw && !ledgerRaw)
  ) {
    throw new ArshbakError('MISSING_REQUIRED_ENTRY');
  }

  let manifest: BackupPayload['manifest'];
  let clips: BackupPayload['clips'];
  let baseTombs: BackupPayload['tombstones'];
  let ledgerTombs: BackupPayload['tombstones'];
  try {
    manifest = JSON.parse(decoder.decode(manifestRaw)) as BackupPayload['manifest'];
    clips = JSON.parse(decoder.decode(clipsRaw)) as BackupPayload['clips'];
    baseTombs = tombRaw
      ? (JSON.parse(decoder.decode(tombRaw)) as BackupPayload['tombstones'])
      : [];
    ledgerTombs = ledgerRaw
      ? (JSON.parse(decoder.decode(ledgerRaw)) as BackupPayload['tombstones'])
      : [];
  } catch {
    throw new ArshbakError('INVALID_HEADER', 'INVALID_PAYLOAD_JSON');
  }
  const tombstones = [...baseTombs, ...ledgerTombs];
  validateBackupPayloadShape(manifest, clips, tombstones);

  const audioFiles = new Map<string, Uint8Array>();
  for (const [id, parts] of audioChunks) {
    const data = concat(parts);
    if (data && data.byteLength > 0) audioFiles.set(id, data);
  }

  return {
    header,
    payload: {
      manifest,
      clips,
      tombstones,
      audioFiles,
    },
  };
}
