// Phase 3 local media vault service. Photos/videos are stored only under
// arsh/kisses and never enter the WebRTC/SQLite manifest sync. Moving media to
// another phone is exclusively an explicit encrypted .arsh parcel export/import.
import { MIN_PASSWORD_CHARS } from '../backup/arshbak';
import {
  ParcelError,
  createParcel,
  decryptAndExtractParcel,
  type ParcelKind,
  type ParcelMediaMeta,
  type ParcelPayload,
  type ParcelPreset,
} from '../backup/parcel';
import { randomUuidV4, sha256Hex } from '../utils/crypto';
import {
  MEDIA_DIR_NAME,
  buildMediaFileName,
  buildMediaRelativePath,
  normalizeMediaExtension,
  parseMediaFileName,
  parseMediaRelativePath,
  validateMediaImport,
  validatePhotoInstantBytes,
  validateVideoInstantBytes,
} from '../utils/media';
import { autoTimeOfDayTag, normalizeMoodTag, normalizeTimeOfDayTag } from '../utils/keepsakeMeta';
import type { ArshDbApi, MediaItemRow, UpdateMediaItemMetadataInput } from '../storage/db';
import type { FileStore } from '../storage/fs';
import type {
  ClipDirection,
  MoodTag,
  TimeOfDayTag,
} from '../types/models';

export interface ImportLocalMediaOptions {
  declaredFileName?: string | null;
  declaredMimeType?: string | null;
  durationMs?: number;
  note?: string;
  moodTag?: MoodTag;
  timeOfDayTag?: TimeOfDayTag;
  direction?: ClipDirection;
  isFavorite?: boolean;
  isClipLocked?: boolean;
  createdAtMs?: number;
  /** Phase 3.1: queue this captured Moment for P2P instant delivery. */
  queueForSend?: boolean;
  /** Which strict capture validator to apply when queueForSend is true. */
  instantKind?: 'photo' | 'video';
  /** Phase 3.1: true when a video Moment was recorded without audio. */
  isMuted?: boolean;
  /** Earliest outbound pickup time (used to enforce the 3 s Undo window). */
  nextRetryAt?: number | null;
}

export interface ExportMediaParcelOptions {
  kind: ParcelKind;
  /** Exactly one id for SINGLE_KISS; ignored (full vault) for FULL_VAULT. */
  ids?: string[];
  password: string;
  myName: string;
  partnerName: string;
  iterations?: number;
  now?: number;
}

export interface ExportMediaParcelResult {
  fileName: string;
  bytes: Uint8Array;
  itemCount: number;
}

export interface ImportMediaParcelResult {
  kind: ParcelKind;
  importedCount: number;
  skippedDuplicates: number;
  importedPresets: number;
  importedIds: string[];
}

export async function importLocalMediaBytes(
  fs: FileStore,
  db: ArshDbApi,
  bytes: Uint8Array,
  opts: ImportLocalMediaOptions = {}
): Promise<MediaItemRow> {
  const instantKind =
    opts.instantKind ??
    (opts.declaredMimeType === 'video/mp4' ||
    (opts.declaredFileName ?? '').toLowerCase().endsWith('.mp4')
      ? 'video'
      : 'photo');
  const validated =
    opts.queueForSend && instantKind === 'video'
      ? validateVideoInstantBytes(bytes, {
          durationMs: opts.durationMs ?? 0,
          isMuted: opts.isMuted === true,
          note: opts.note,
          createdAtMs: opts.createdAtMs,
        })
      : opts.queueForSend
        ? validatePhotoInstantBytes(bytes, { note: opts.note, createdAtMs: opts.createdAtMs })
        : validateMediaImport(bytes, {
            declaredFileName: opts.declaredFileName,
            declaredMimeType: opts.declaredMimeType,
            durationMs: opts.durationMs,
            note: opts.note,
            createdAtMs: opts.createdAtMs,
          });
  const id = randomUuidV4();
  const fileName = buildMediaFileName(id, validated.extension);
  const checksum = sha256Hex(bytes);
  const createdAtMs = opts.createdAtMs ?? Date.now();
  const timeOfDayTag = normalizeTimeOfDayTag(
    opts.timeOfDayTag ?? autoTimeOfDayTag(createdAtMs),
    createdAtMs
  );
  const moodTag = normalizeMoodTag(opts.moodTag);

  await fs.writeBytes(MEDIA_DIR_NAME, fileName, bytes);
  try {
    return await db.insertMediaItem({
      id,
      mediaType: validated.mediaType,
      direction: opts.direction === 'received' ? 'received' : 'sent',
      fileName,
      fileSizeBytes: bytes.byteLength,
      checksumSha256: checksum,
      durationMs: validated.durationMs,
      note: validated.note,
      moodTag,
      timeOfDayTag,
      isFavorite: opts.isFavorite,
      isClipLocked: opts.isClipLocked,
      createdAtMs,
      syncState: opts.queueForSend ? 'queued' : 'local_only',
      isMuted:
        'isMuted' in validated ? validated.isMuted === true : opts.isMuted === true,
      nextRetryAt: opts.nextRetryAt,
    });
  } catch (err) {
    // Do not leave an orphaned media blob if SQLite rejects the insert.
    try {
      await fs.deleteIfExists(MEDIA_DIR_NAME, fileName);
    } catch {
      // best effort
    }
    throw err;
  }
}

export async function updateMediaMetadata(
  db: ArshDbApi,
  id: string,
  patch: UpdateMediaItemMetadataInput
): Promise<MediaItemRow | null> {
  return db.updateMediaItemMetadata(id, patch);
}

export async function deleteMediaItem(
  fs: FileStore,
  db: ArshDbApi,
  id: string
): Promise<boolean> {
  return db.deleteMediaItem(id, fs);
}

export async function exportMediaParcel(
  fs: FileStore,
  db: ArshDbApi,
  opts: ExportMediaParcelOptions
): Promise<ExportMediaParcelResult> {
  if (opts.password.length < MIN_PASSWORD_CHARS) {
    throw new ParcelError('PASSWORD_TOO_SHORT');
  }
  const allRows = await db.getAllMediaItems();
  let rows: MediaItemRow[];
  if (opts.kind === 'SINGLE_KISS') {
    const ids = opts.ids ?? [];
    if (ids.length !== 1) throw new Error('INVALID_MEDIA_SELECTION');
    const row = allRows.find((r) => r.id === ids[0]);
    if (!row) throw new Error('MEDIA_NOT_FOUND');
    rows = [row];
  } else {
    rows = allRows.slice().reverse(); // ascending created_at for deterministic archives
  }

  let totalBytes = 0;
  const items: ParcelMediaMeta[] = [];
  const files = new Map<string, Uint8Array>();
  for (const row of rows) {
    const parsed = parseMediaFileName(row.file_name, row.id);
    if (!parsed) throw new Error('INVALID_MEDIA_RECORD');
    const relative = parseMediaRelativePath(`${MEDIA_DIR_NAME}/${row.file_name}`, row.id);
    if (!relative || !relative.relativePath.startsWith('kisses/')) {
      throw new Error('INVALID_MEDIA_PATH');
    }
    const bytes = await fs.readBytes(MEDIA_DIR_NAME, parsed.fileName);
    if (
      bytes.byteLength < 1 ||
      bytes.byteLength !== row.file_size_bytes ||
      bytes.byteLength > 50 * 1024 * 1024
    ) {
      throw new Error('MEDIA_SIZE_MISMATCH');
    }
    if (sha256Hex(bytes) !== row.checksum_sha256) {
      throw new Error('MEDIA_CHECKSUM_MISMATCH');
    }
    totalBytes += bytes.byteLength;
    if (totalBytes > 250 * 1024 * 1024) {
      throw new ParcelError('ZIP_BOMB_LIMIT');
    }
    const entryName = buildMediaRelativePath(row.id, parsed.extension);
    items.push({
      id: row.id,
      mediaType: row.media_type,
      senderOriginal: row.direction,
      entryName,
      extension: normalizeMediaExtension(parsed.extension) ?? parsed.extension,
      fileName: buildMediaFileName(row.id, parsed.extension),
      fileSizeBytes: row.file_size_bytes,
      checksumSha256: row.checksum_sha256,
      durationMs: row.duration_ms,
      note: row.note,
      moodTag: row.mood_tag,
      timeOfDayTag: row.time_of_day_tag,
      isFavorite: row.is_favorite,
      isClipLocked: row.is_clip_locked,
      createdAtMs: row.created_at_ms,
    });
    files.set(entryName, bytes);
  }

  let presets: ParcelPreset[] = [];
  if (opts.kind === 'FULL_VAULT') {
    const presetRows = await db.getMixPresets();
    presets = presetRows.slice(0, 50).map((p) => ({
      title: p.title,
      includeVoice: p.include_voice === 1,
      includeVideo: p.include_video === 1,
      includePhoto: p.include_photo === 1,
      favoritesOnly: p.favorites_only === 1,
      partnerOnly: p.partner_only === 1,
      moodFilterCsv: p.mood_filter_csv,
      shuffle: p.shuffle === 1,
      photoDurationSec: p.photo_duration_sec,
      audioPauseSec: p.audio_pause_sec,
    }));
  }

  const now = opts.now ?? Date.now();
  const payload: ParcelPayload = {
    manifest: {
      version: 1,
      kind: opts.kind,
      exportedAt: now,
      myName: opts.myName,
      partnerName: opts.partnerName,
      items,
      presets,
    },
    files,
  };
  const bytes = createParcel(payload, opts.password, {
    iterations: opts.iterations,
    now,
  });
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const fileName =
    opts.kind === 'SINGLE_KISS'
      ? `kiss_${rows[0].id.replace(/-/g, '').slice(0, 8)}.arsh`
      : `keepsake_vault_${stamp}.arsh`;
  return { fileName, bytes, itemCount: items.length };
}

export async function importMediaParcel(
  fs: FileStore,
  db: ArshDbApi,
  raw: Uint8Array,
  password: string,
  opts: { now?: number } = {}
): Promise<ImportMediaParcelResult> {
  let freeDiskBytes = 0;
  try {
    freeDiskBytes = await fs.getFreeDiskBytes();
  } catch {
    freeDiskBytes = 0;
  }
  const { payload } = decryptAndExtractParcel(raw, password, freeDiskBytes);
  const now = opts.now ?? Date.now();
  let importedCount = 0;
  let skippedDuplicates = 0;
  const importedIds: string[] = [];

  const toImport: Array<{
    item: (typeof payload.manifest.items)[number];
    bytes: Uint8Array;
    fileName: string;
    direction: ClipDirection;
  }> = [];
  for (const item of payload.manifest.items) {
    const existing = await db.getMediaItemById(item.id);
    if (existing) {
      skippedDuplicates += 1;
      continue;
    }
    const bytes = payload.files.get(item.entryName);
    if (!bytes) throw new ParcelError('MISSING_REQUIRED_ENTRY', item.entryName);
    const parsed = parseMediaFileName(item.fileName, item.id);
    if (!parsed) throw new ParcelError('UNSAFE_ZIP_ENTRY', item.fileName);
    const direction: ClipDirection =
      payload.manifest.kind === 'SINGLE_KISS' ? 'received' : item.senderOriginal;
    toImport.push({ item, bytes, fileName: parsed.fileName, direction });
  }

  let currentFileName: string | null = null;
  try {
    for (const { item, bytes, fileName, direction } of toImport) {
      currentFileName = fileName;
      await fs.writeBytes(MEDIA_DIR_NAME, fileName, bytes);
      await db.insertMediaItem({
        id: item.id,
        mediaType: item.mediaType,
        direction,
        fileName,
        fileSizeBytes: bytes.byteLength,
        checksumSha256: item.checksumSha256,
        durationMs: item.durationMs,
        note: item.note,
        moodTag: item.moodTag,
        timeOfDayTag: normalizeTimeOfDayTag(item.timeOfDayTag, item.createdAtMs),
        isFavorite: item.isFavorite === 1,
        isClipLocked: item.isClipLocked === 1,
        createdAtMs: item.createdAtMs,
        importedAtMs: now,
      });
      importedCount += 1;
      importedIds.push(item.id);
      currentFileName = null;
    }
  } catch (err) {
    // Partial-failure cleanup: roll back every row/file created by this parcel
    // and any partially written current blob so a failed open never leaves a
    // half-imported vault behind.
    if (currentFileName) {
      try {
        await fs.deleteIfExists(MEDIA_DIR_NAME, currentFileName);
      } catch {
        // best effort
      }
    }
    for (const id of importedIds) {
      try {
        await db.deleteMediaItem(id, fs);
      } catch {
        // best effort
      }
    }
    throw err;
  }

  let importedPresets = 0;
  const existingPresets = await db.getMixPresets();
  for (const preset of payload.manifest.presets) {
    const duplicate = existingPresets.some(
      (p) =>
        p.title === preset.title &&
        (p.include_voice === 1) === preset.includeVoice &&
        (p.include_video === 1) === preset.includeVideo &&
        (p.include_photo === 1) === preset.includePhoto &&
        (p.favorites_only === 1) === preset.favoritesOnly &&
        (p.partner_only === 1) === preset.partnerOnly &&
        p.mood_filter_csv === preset.moodFilterCsv &&
        (p.shuffle === 1) === preset.shuffle &&
        p.photo_duration_sec === preset.photoDurationSec &&
        p.audio_pause_sec === preset.audioPauseSec
    );
    if (duplicate) continue;
    try {
      const moodFilters = preset.moodFilterCsv
        ? (preset.moodFilterCsv.split(',') as MoodTag[])
        : [];
      await db.createMixPreset({
        title: preset.title,
        includeVoice: preset.includeVoice,
        includeVideo: preset.includeVideo,
        includePhoto: preset.includePhoto,
        favoritesOnly: preset.favoritesOnly,
        partnerOnly: preset.partnerOnly,
        moodFilters,
        shuffle: preset.shuffle,
        photoDurationSec: preset.photoDurationSec,
        audioPauseSec: preset.audioPauseSec,
        createdAtMs: now,
      });
      importedPresets += 1;
    } catch {
      // A single malformed preset must not roll back successfully imported media.
    }
  }

  return {
    kind: payload.manifest.kind,
    importedCount,
    skippedDuplicates,
    importedPresets,
    importedIds,
  };
}

export function mediaFileUri(fileName: string): string | null {
  const parsed = parseMediaFileName(fileName);
  if (!parsed) return null;
  // Use expo-file-system lazily in UI; this helper returns a relative marker
  // validated against the confinement rules (callers build the File object).
  return `arsh/${MEDIA_DIR_NAME}/${parsed.fileName}`;
}
