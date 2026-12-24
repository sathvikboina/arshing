// Local SQLite schema + data access (spec §3.2, §7, §8, §9) — WAL,
// foreign_keys ON, user_version = 6, 7 tables (v1 + Phase 2 keepsake
// migration + Phase 3 local media vault + Phase 3.1 photo/video moment sync
// state + delete-for-both media tombstones).
// couple_profile + clips prefix are
// verbatim from the spec; the clips tail and tables 3–4 are reconstructed from
// §7–§9 & §17.1 (the PDF truncates table 2) and marked RECONSTRUCTED.
//
// `createArshDbApi(db)` lets tests open independent real SQLite databases (one
// per simulated phone) while production uses the singleton `getDbApi()`.
import * as SQLite from 'expo-sqlite';
import type {
  ClipDirection,
  ClipMetaFrame,
  ClipRow,
  MediaSyncState,
  MediaType,
  MoodTag,
  PairingVerificationState,
  SharedClipMetadata,
  TimeOfDayTag,
} from '../types/models';
import { MEDIA_SYNC_STATES } from '../types/models';
import {
  MAX_AUDIO_FILE_BYTES,
  MAX_MEDIA_DURATION_MS,
  MAX_MEDIA_FILE_BYTES,
  MAX_SEND_ATTEMPTS,
  RETRY_BACKOFF_MS,
} from '../types/models';
import type { BackupClip, BackupPayload } from '../backup/arshbak';
import {
  DEFAULT_MOOD_TAG,
  autoTimeOfDayTag,
  isMoodTag,
  normalizeMoodTag,
  normalizeTimeOfDayTag,
  timeOfDayFromLegacyContextTag,
} from '../utils/keepsakeMeta';
import { isSha256Hex, isSafeUuidV4 } from '../utils/protocol';
import {
  MEDIA_DIR_NAME,
  buildMediaFileName,
  isValidMediaFileName,
  parseMediaFileName,
} from '../utils/media';
import { ensureDir, DIR_NAMES, type FileStore } from './fs';

export const SCHEMA_VERSION = 6;

export interface SchemaMigration {
  version: number;
  sql: string;
}

/**
 * Ordered, forward-only upgrades applied on top of the base v1 schema.
 * v2 adds Phase 2 keepsake metadata columns + mix_presets.
 */
export const MIGRATIONS: readonly SchemaMigration[] = [
  {
    version: 2,
    sql: `
      ALTER TABLE clips ADD COLUMN mood_tag TEXT NOT NULL DEFAULT 'BIG_KISS'
        CHECK (mood_tag IN ('GOODNIGHT', 'BIG_KISS', 'MISS_YOU', 'GIGGLES', 'MORNING', 'FOREVER'));
      ALTER TABLE clips ADD COLUMN time_of_day_tag TEXT NOT NULL DEFAULT 'Morning'
        CHECK (time_of_day_tag IN ('Morning', 'Afternoon', 'Evening', 'Late Night'));
      ALTER TABLE clips ADD COLUMN is_clip_locked INTEGER NOT NULL DEFAULT 0
        CHECK (is_clip_locked IN (0, 1));

      -- Phase 2 mix presets (ported from MixPresetEntity.kt):
      CREATE TABLE IF NOT EXISTS mix_presets (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 64),
        include_voice INTEGER NOT NULL DEFAULT 1 CHECK (include_voice IN (0, 1)),
        include_video INTEGER NOT NULL DEFAULT 0 CHECK (include_video IN (0, 1)),
        include_photo INTEGER NOT NULL DEFAULT 0 CHECK (include_photo IN (0, 1)),
        favorites_only INTEGER NOT NULL DEFAULT 0 CHECK (favorites_only IN (0, 1)),
        partner_only INTEGER NOT NULL DEFAULT 0 CHECK (partner_only IN (0, 1)),
        mood_filter_csv TEXT NOT NULL DEFAULT '' CHECK (length(mood_filter_csv) <= 128),
        shuffle INTEGER NOT NULL DEFAULT 1 CHECK (shuffle IN (0, 1)),
        photo_duration_sec INTEGER NOT NULL DEFAULT 5
          CHECK (photo_duration_sec BETWEEN 1 AND 30),
        audio_pause_sec INTEGER NOT NULL DEFAULT 2 CHECK (audio_pause_sec BETWEEN 1 AND 30),
        created_at_ms INTEGER NOT NULL
      );
    `,
  },
  {
    version: 3,
    sql: `
      -- Phase 3 media vault (Moments). Imported media never enters the sync
      -- manifest and moves only via explicit encrypted .arsh parcels; Phase 3.1
      -- camera-captured Moments later sync P2P via v4-v6 columns.
      CREATE TABLE IF NOT EXISTS media_items (
        id TEXT PRIMARY KEY,
        media_type TEXT NOT NULL CHECK (media_type IN ('photo', 'video')),
        direction TEXT NOT NULL CHECK (direction IN ('sent', 'received')),
        file_name TEXT NOT NULL UNIQUE CHECK (length(file_name) BETWEEN 5 AND 80),
        file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes BETWEEN 1 AND 52428800),
        checksum_sha256 TEXT NOT NULL CHECK (length(checksum_sha256) = 64),
        duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms BETWEEN 0 AND 3600000),
        note TEXT NOT NULL DEFAULT '' CHECK (length(note) <= 120),
        mood_tag TEXT NOT NULL DEFAULT 'BIG_KISS'
          CHECK (mood_tag IN ('GOODNIGHT', 'BIG_KISS', 'MISS_YOU', 'GIGGLES', 'MORNING', 'FOREVER')),
        time_of_day_tag TEXT NOT NULL DEFAULT 'Morning'
          CHECK (time_of_day_tag IN ('Morning', 'Afternoon', 'Evening', 'Late Night')),
        is_favorite INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1)),
        is_clip_locked INTEGER NOT NULL DEFAULT 0 CHECK (is_clip_locked IN (0, 1)),
        created_at_ms INTEGER NOT NULL,
        imported_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_media_items_created_at
        ON media_items (created_at_ms DESC, id ASC);
    `,
  },
  {
    version: 4,
    sql: `
      -- Phase 3.1 photo instants: only explicitly queued photo rows enter the
      -- existing WebRTC chunk transfer. Videos/local photos stay local_only.
      ALTER TABLE media_items ADD COLUMN sync_state TEXT NOT NULL DEFAULT 'local_only'
        CHECK (sync_state IN ('local_only', 'queued', 'sending', 'delivered', 'failed'));
      ALTER TABLE media_items ADD COLUMN sent_at INTEGER;
      ALTER TABLE media_items ADD COLUMN received_at INTEGER;
      ALTER TABLE media_items ADD COLUMN attempt_count INTEGER NOT NULL DEFAULT 0
        CHECK (attempt_count >= 0);
      ALTER TABLE media_items ADD COLUMN next_retry_at INTEGER;
      ALTER TABLE media_items ADD COLUMN last_error TEXT;
      CREATE INDEX IF NOT EXISTS idx_media_items_sync
        ON media_items (sync_state, next_retry_at, created_at_ms);
    `,
  },
  {
    version: 5,
    sql: `
      -- Phase 3.1 Moments: remember whether a video moment was recorded muted.
      ALTER TABLE media_items ADD COLUMN is_muted INTEGER NOT NULL DEFAULT 0
        CHECK (is_muted IN (0, 1));
    `,
  },
  {
    version: 6,
    sql: `
      -- Delete-for-both Moments tombstones. Forward-only ledger kept separate
      -- from clips/backup/parcel formats; blocks delayed or duplicate chunks.
      CREATE TABLE IF NOT EXISTS deleted_media_ids (
        id TEXT PRIMARY KEY,
        deleted_at INTEGER NOT NULL
      );
    `,
  },
];

export interface MediaItemRow {
  id: string;
  media_type: MediaType;
  direction: ClipDirection;
  file_name: string;
  file_size_bytes: number;
  checksum_sha256: string;
  duration_ms: number;
  note: string;
  mood_tag: MoodTag;
  time_of_day_tag: TimeOfDayTag;
  is_favorite: 0 | 1;
  is_clip_locked: 0 | 1;
  created_at_ms: number;
  imported_at_ms: number;
  // Phase 3.1 (schema v4) photo instant delivery state.
  sync_state: MediaSyncState;
  sent_at: number | null;
  received_at: number | null;
  attempt_count: number;
  next_retry_at: number | null;
  last_error: string | null;
  is_muted: 0 | 1;
}

export interface InsertMediaItemInput {
  id: string;
  mediaType: MediaType;
  direction: ClipDirection;
  fileName: string;
  fileSizeBytes: number;
  checksumSha256: string;
  durationMs: number;
  note?: string;
  moodTag?: MoodTag;
  timeOfDayTag?: TimeOfDayTag;
  isFavorite?: boolean;
  isClipLocked?: boolean;
  createdAtMs: number;
  importedAtMs?: number;
  syncState?: MediaSyncState;
  sentAt?: number | null;
  receivedAt?: number | null;
  isMuted?: boolean;
  /** Earliest time this row may be picked up by the outbound queue. */
  nextRetryAt?: number | null;
}

export interface CommitReceivedPhotoInstantInput {
  id: string;
  checksumSha256: string;
  fileSizeBytes: number;
  note: string;
  moodTag: MoodTag;
  timeOfDayTag: TimeOfDayTag;
  createdAtMs: number;
  receivedAt: number;
}

export interface CommitReceivedMediaInstantInput {
  id: string;
  mediaType: MediaType;
  durationMs: number;
  isMuted?: boolean;
  checksumSha256: string;
  fileSizeBytes: number;
  note: string;
  moodTag: MoodTag;
  timeOfDayTag: TimeOfDayTag;
  createdAtMs: number;
  receivedAt: number;
}

export interface UpdateMediaItemMetadataInput {
  note?: string;
  moodTag?: MoodTag;
  timeOfDayTag?: TimeOfDayTag;
  isFavorite?: boolean;
  isClipLocked?: boolean;
}

export interface MixPresetRow {
  id: number;
  title: string;
  include_voice: 0 | 1;
  include_video: 0 | 1;
  include_photo: 0 | 1;
  favorites_only: 0 | 1;
  partner_only: 0 | 1;
  mood_filter_csv: string;
  shuffle: 0 | 1;
  photo_duration_sec: number;
  audio_pause_sec: number;
  created_at_ms: number;
}

export interface CreateMixPresetInput {
  title: string;
  includeVoice?: boolean;
  includeVideo?: boolean;
  includePhoto?: boolean;
  favoritesOnly?: boolean;
  partnerOnly?: boolean;
  moodFilters?: MoodTag[];
  shuffle?: boolean;
  photoDurationSec?: number;
  audioPauseSec?: number;
  createdAtMs?: number;
}

export interface CoupleProfileRow {
  id: number;
  my_name: string;
  partner_name: string;
  partner_device_id: string | null;
  my_push_token: string | null;
  partner_push_token: string | null;
  is_demo_mode: number;
  storage_warn_bytes: number;
  pairing_version: number;
  pairing_verification_state: PairingVerificationState;
  partner_safety_confirmed: number;
  manifest_gen: number;
  tombstone_gen: number;
  paired_at: number;
}

/** Base v1 DDL. Fresh databases run this, then every later migration in order. */
export const SCHEMA_SQL_V1 = `
  CREATE TABLE IF NOT EXISTS couple_profile (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    my_name TEXT NOT NULL,
    partner_name TEXT NOT NULL,
    partner_device_id TEXT,
    my_push_token TEXT,
    partner_push_token TEXT,
    is_demo_mode INTEGER NOT NULL DEFAULT 0 CHECK (is_demo_mode IN (0, 1)),
    storage_warn_bytes INTEGER NOT NULL DEFAULT 262144000,
    pairing_version INTEGER NOT NULL DEFAULT 1,
    pairing_verification_state TEXT NOT NULL DEFAULT 'unverified'
      CHECK (pairing_verification_state IN ('unverified', 'local_confirmed', 'verified', 'mismatch')),
    partner_safety_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (partner_safety_confirmed IN (0, 1)),
    manifest_gen INTEGER NOT NULL DEFAULT 1,
    tombstone_gen INTEGER NOT NULL DEFAULT 0,
    paired_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS clips (
    id TEXT PRIMARY KEY,
    direction TEXT NOT NULL CHECK (direction IN ('sent', 'received')),
    audio_state TEXT NOT NULL CHECK (audio_state IN ('present', 'reclaimed', 'missing')),
    local_uri TEXT,
    file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes BETWEEN 1 AND 262144),
    duration_ms INTEGER NOT NULL CHECK (duration_ms BETWEEN 500 AND 8500),
    checksum_sha256 TEXT NOT NULL CHECK (length(checksum_sha256) = 64),
    context_tag TEXT NOT NULL CHECK (length(context_tag) <= 64),
    memory_note TEXT CHECK (memory_note IS NULL OR length(memory_note) <= 120),
    transfer_state TEXT NOT NULL
      CHECK (transfer_state IN ('queued', 'sending', 'delivered', 'failed', 'received')),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_retry_at INTEGER,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    -- RECONSTRUCTED tail columns referenced in §7 & §8:
    delivered_at INTEGER,
    received_at INTEGER,
    is_favorite INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1)),
    played_count INTEGER NOT NULL DEFAULT 0 CHECK (played_count >= 0),
    last_played_at INTEGER
  );

  -- RECONSTRUCTED Table 3 (referenced in §7.4, §8.3, §8.4, §17.1):
  CREATE TABLE IF NOT EXISTS deleted_clip_ids (
    id TEXT PRIMARY KEY,
    deleted_at INTEGER NOT NULL
  );

  -- RECONSTRUCTED Table 4 (signaling replay protection; §9.2, §17.1):
  CREATE TABLE IF NOT EXISTS seen_nonces (
    nonce TEXT PRIMARY KEY,
    seen_at INTEGER NOT NULL
  );
`;

export async function getSchemaVersion(db: SQLite.SQLiteDatabase): Promise<number> {
  const row = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  return Number(row?.user_version ?? 0);
}

/**
 * Applies the base schema and all forward-only migrations. Fresh installs and
 * upgraded installs converge on the exact same schema. Refuses to open a
 * database created by a newer app version instead of silently corrupting it.
 */
export async function initSchema(
  db: SQLite.SQLiteDatabase,
  migrations: readonly SchemaMigration[] = MIGRATIONS
): Promise<void> {
  await db.execAsync('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  const existing = await getSchemaVersion(db);
  if (existing > SCHEMA_VERSION) {
    throw new Error(`DB_SCHEMA_TOO_NEW:${existing}`);
  }

  if (existing === 0) {
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.execAsync(SCHEMA_SQL_V1);
      await txn.execAsync('PRAGMA user_version = 1');
    });
  }

  let version = existing === 0 ? 1 : existing;
  for (const migration of migrations) {
    if (migration.version <= version) continue;
    if (migration.version > SCHEMA_VERSION) {
      throw new Error(`DB_MIGRATION_TOO_NEW:${migration.version}`);
    }
    await db.withExclusiveTransactionAsync(async (txn) => {
      await txn.execAsync(migration.sql);
      await txn.execAsync(`PRAGMA user_version = ${migration.version}`);
    });
    version = migration.version;
  }

  const finalVersion = await getSchemaVersion(db);
  if (finalVersion !== SCHEMA_VERSION) {
    throw new Error(`DB_SCHEMA_VERSION_MISMATCH:${finalVersion}`);
  }
}

// ============================================================================
// Database API factory
// ============================================================================

export interface CommitReceivedClipInput {
  meta: ClipMetaFrame;
  expectedLocalDirection: ClipDirection;
  localUri: string;
  receivedAt: number;
}

export interface InsertRecordedClipInput {
  id: string;
  fileSizeBytes: number;
  durationMs: number;
  checksumSha256: string;
  contextTag: string;
  memoryNote: string | null;
  createdAt: number;
  moodTag?: MoodTag;
  timeOfDayTag?: TimeOfDayTag;
}

export interface ArshDbApi {
  readonly raw: SQLite.SQLiteDatabase;

  // couple_profile
  getCoupleProfile(): Promise<CoupleProfileRow | null>;
  upsertCoupleProfile(p: {
    myName: string;
    partnerName: string;
    partnerDeviceId: string | null;
    isDemoMode?: boolean;
    pairingVersion?: number;
    verificationState?: PairingVerificationState;
    pairedAt?: number;
  }): Promise<void>;
  setPartnerDeviceId(partnerDeviceId: string): Promise<void>;
  setPartnerPushToken(pushToken: string | null): Promise<void>;
  markLocalCodesConfirmed(): Promise<PairingVerificationState>;
  applyPartnerSafetyConfirm(): Promise<PairingVerificationState>;
  markSafetyMismatch(): Promise<void>;
  getManifestGen(): Promise<number>;
  bumpManifestGen(): Promise<number>;
  bumpTombstoneGen(): Promise<number>;
  getVerificationState(): Promise<PairingVerificationState>;
  getTombstoneCount(): Promise<number>;
  /** Phase 3 Relink: bumps pairing_version + resets verification, keeps clips/vault intact. */
  commitRelinkProfile(newPairingVersion: number): Promise<void>;

  // seen_nonces
  isNonceSeen(nonce: string): Promise<boolean>;
  rememberNonce(nonce: string, now?: number): Promise<void>;
  pruneSeenNonces(cutoff: number): Promise<void>;

  // clips
  getClipById(id: string): Promise<ClipRow | null>;
  getAllClips(): Promise<ClipRow[]>;
  getAllClipIdsAndPresentState(): Promise<Array<{ id: string; audio_state: string }>>;
  isTombstoned(id: string): Promise<boolean>;
  getClipTombstones(): Promise<Array<{ id: string; deleted_at: number }>>;
  getNextQueuedLiveClip(now: number): Promise<ClipRow | null>;
  markSending(id: string): Promise<void>;
  markMissingFile(id: string): Promise<void>;
  markDeliveredIfSent(id: string, receivedAt: number): Promise<void>;
  scheduleRetryOrFail(
    id: string,
    reason: string,
    retryable: boolean,
    fixedBackoffMs?: number,
    now?: number
  ): Promise<void>;
  resetSendingToQueued(): Promise<void>;
  markClipAudioMissing(id: string): Promise<void>;
  markClipAudioPresentFromRelink(id: string, localUri: string): Promise<void>;
  commitReceivedClip(input: CommitReceivedClipInput): Promise<boolean>;
  deleteClipLocally(id: string, now: number): Promise<void>;
  insertRecordedClip(input: InsertRecordedClipInput): Promise<void>;
  setFavorite(id: string, favorite: boolean): Promise<void>;
  recordPlayed(id: string, now: number): Promise<void>;
  retryClipManually(id: string): Promise<void>;
  // Phase 2 keepsake metadata (personal, never bumps manifest_gen)
  setMoodTag(id: string, moodTag: MoodTag): Promise<void>;
  setTimeOfDayTag(id: string, timeOfDayTag: TimeOfDayTag): Promise<void>;
  setClipLocked(id: string, locked: boolean): Promise<void>;
  getMixPresets(): Promise<MixPresetRow[]>;
  createMixPreset(input: CreateMixPresetInput): Promise<MixPresetRow>;
  deleteMixPreset(id: number): Promise<void>;

  // Phase 3 local media vault (never participates in wire sync / manifest_gen)
  getAllMediaItems(): Promise<MediaItemRow[]>;
  getMediaItemById(id: string): Promise<MediaItemRow | null>;
  insertMediaItem(input: InsertMediaItemInput): Promise<MediaItemRow>;
  updateMediaItemMetadata(
    id: string,
    patch: UpdateMediaItemMetadataInput
  ): Promise<MediaItemRow | null>;
  deleteMediaItem(id: string, fs: FileStore): Promise<boolean>;
  isMediaTombstoned(id: string): Promise<boolean>;
  getMediaTombstones(): Promise<Array<{ id: string; deleted_at: number }>>;
  /** Single SQLite tx: remove media row + insert media tombstone, then unlink local file. */
  deleteMediaItemWithTombstone(id: string, now: number, fs: FileStore): Promise<boolean>;
  getMediaStorageBytes(): Promise<number>;
  // Phase 3.1 photo instant queue/delivery (media_items only; never manifest_gen)
  getNextQueuedPhotoInstant(now: number): Promise<MediaItemRow | null>;
  markMediaSending(id: string): Promise<void>;
  markMediaDeliveredIfSent(id: string, sentAt: number): Promise<void>;
  scheduleMediaRetryOrFail(
    id: string,
    reason: string,
    retryable: boolean,
    fixedBackoffMs?: number,
    now?: number
  ): Promise<void>;
  resetMediaSendingToQueued(): Promise<void>;
  retryMediaItemManually(id: string): Promise<void>;
  commitReceivedPhotoInstant(input: CommitReceivedPhotoInstantInput): Promise<boolean>;
  commitReceivedMediaInstant(input: CommitReceivedMediaInstantInput): Promise<boolean>;

  // manifest
  readManifestSnapshot(): Promise<{ manifestGen: number; clips: ClipRow[] }>;
  applyRemoteSnapshot(
    entries: SharedClipMetadata[],
    relinkedIds?: string[]
  ): Promise<{ wantMissingIds: string[]; wantRepairIds: string[]; relinkedIds: string[] }>;

  // Phase 3 backup / restore / reclaim / clear
  getExistingVaultClipIds(): Promise<string[]>;
  commitRestoredMetadata(
    clips: BackupPayload['clips'],
    tombstones: BackupPayload['tombstones'],
    fs: FileStore
  ): Promise<void>;
  reclaimClipsOlderThan(cutoffMs: number, fs: FileStore): Promise<number>;
  reclaimOldClips(cutoffMs: number, fs: FileStore): Promise<number>;
  clearLocalJar(fs: FileStore): Promise<void>;
  exportBackupPayload(
    myName: string,
    partnerName: string,
    pairingVersion: number,
    fs: FileStore
  ): Promise<BackupPayload>;
  readBackupPayload(
    myName: string,
    partnerName: string,
    pairingVersion: number,
    fs: FileStore
  ): Promise<BackupPayload>;

  // maintenance
  runDbColdStartCleanup(now?: number): Promise<void>;
  getAudioStorageBytes(): Promise<number>;
  close(): Promise<void>;
}

export async function createArshDbApi(db: SQLite.SQLiteDatabase): Promise<ArshDbApi> {
  await initSchema(db);

  function timeOfDayForContext(contextTag: string, createdAt: number): TimeOfDayTag {
    return timeOfDayFromLegacyContextTag(contextTag) ?? autoTimeOfDayTag(createdAt);
  }

  const getCoupleProfile = () =>
    db.getFirstAsync<CoupleProfileRow>('SELECT * FROM couple_profile WHERE id = 1');

  const getManifestGen = async (): Promise<number> => {
    const row = await db.getFirstAsync<{ manifest_gen: number }>(
      'SELECT manifest_gen FROM couple_profile WHERE id = 1'
    );
    return row?.manifest_gen ?? 1;
  };

  const bumpManifestGen = async (): Promise<number> => {
    await db.runAsync('UPDATE couple_profile SET manifest_gen = manifest_gen + 1 WHERE id = 1');
    const row = await db.getFirstAsync<{ manifest_gen: number }>(
      'SELECT manifest_gen FROM couple_profile WHERE id = 1'
    );
    return row?.manifest_gen ?? 1;
  };

  const api: ArshDbApi = {
    raw: db,

    // ---------- couple_profile ----------
    getCoupleProfile,

    async upsertCoupleProfile(p) {
      await db.runAsync(
        `INSERT INTO couple_profile
           (id, my_name, partner_name, partner_device_id, is_demo_mode, pairing_version,
            pairing_verification_state, partner_safety_confirmed, manifest_gen, tombstone_gen, paired_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, 0, 1, 0, ?)
         ON CONFLICT(id) DO UPDATE SET
           my_name = excluded.my_name,
           partner_name = excluded.partner_name,
           partner_device_id = excluded.partner_device_id,
           is_demo_mode = excluded.is_demo_mode,
           pairing_version = excluded.pairing_version,
           pairing_verification_state = excluded.pairing_verification_state,
           partner_safety_confirmed = 0`,
        p.myName,
        p.partnerName,
        p.partnerDeviceId,
        p.isDemoMode ? 1 : 0,
        p.pairingVersion ?? 1,
        p.verificationState ?? 'unverified',
        p.pairedAt ?? Date.now()
      );
    },

    async setPartnerDeviceId(partnerDeviceId) {
      await db.runAsync('UPDATE couple_profile SET partner_device_id = ? WHERE id = 1', partnerDeviceId);
    },

    async setPartnerPushToken(pushToken) {
      await db.runAsync('UPDATE couple_profile SET partner_push_token = ? WHERE id = 1', pushToken);
    },

    async markLocalCodesConfirmed() {
      const row = await getCoupleProfile();
      if (!row) throw new Error('NO_COUPLE_PROFILE');
      if (row.pairing_verification_state === 'verified') return 'verified';
      if (row.pairing_verification_state === 'mismatch') return 'mismatch';
      const next: PairingVerificationState =
        row.partner_safety_confirmed === 1 ? 'verified' : 'local_confirmed';
      await db.runAsync('UPDATE couple_profile SET pairing_verification_state = ? WHERE id = 1', next);
      return next;
    },

    async applyPartnerSafetyConfirm() {
      const row = await getCoupleProfile();
      if (!row) throw new Error('NO_COUPLE_PROFILE');
      if (row.pairing_verification_state === 'mismatch') return 'mismatch';
      const next: PairingVerificationState =
        row.pairing_verification_state === 'local_confirmed' ||
        row.pairing_verification_state === 'verified'
          ? 'verified'
          : 'unverified';
      await db.runAsync(
        'UPDATE couple_profile SET partner_safety_confirmed = 1, pairing_verification_state = ? WHERE id = 1',
        next
      );
      return next;
    },

    async markSafetyMismatch() {
      await db.runAsync("UPDATE couple_profile SET pairing_verification_state = 'mismatch' WHERE id = 1");
    },

    getManifestGen,
    bumpManifestGen,

    async bumpTombstoneGen() {
      await db.runAsync('UPDATE couple_profile SET tombstone_gen = tombstone_gen + 1 WHERE id = 1');
      const row = await db.getFirstAsync<{ tombstone_gen: number }>(
        'SELECT tombstone_gen FROM couple_profile WHERE id = 1'
      );
      return row?.tombstone_gen ?? 0;
    },

    async getVerificationState() {
      const row = await db.getFirstAsync<{ pairing_verification_state: PairingVerificationState }>(
        'SELECT pairing_verification_state FROM couple_profile WHERE id = 1'
      );
      return row?.pairing_verification_state ?? 'unverified';
    },

    async getTombstoneCount() {
      const row = await db.getFirstAsync<{ n: number }>('SELECT COUNT(*) AS n FROM deleted_clip_ids');
      return row?.n ?? 0;
    },

    async commitRelinkProfile(newPairingVersion) {
      await db.runAsync(
        `UPDATE couple_profile
         SET pairing_version = ?,
             pairing_verification_state = 'unverified',
             partner_safety_confirmed = 0,
             partner_device_id = NULL
         WHERE id = 1`,
        newPairingVersion
      );
    },

    // ---------- seen_nonces ----------
    async isNonceSeen(nonce) {
      const row = await db.getFirstAsync<{ nonce: string }>(
        'SELECT nonce FROM seen_nonces WHERE nonce = ?',
        nonce
      );
      return row !== null;
    },

    async rememberNonce(nonce, now = Date.now()) {
      await db.runAsync('INSERT OR IGNORE INTO seen_nonces (nonce, seen_at) VALUES (?, ?)', nonce, now);
    },

    async pruneSeenNonces(cutoff) {
      await db.runAsync('DELETE FROM seen_nonces WHERE seen_at < ?', cutoff);
    },

    // ---------- clips ----------
    async getClipById(id) {
      return db.getFirstAsync<ClipRow>('SELECT * FROM clips WHERE id = ?', id);
    },

    async getAllClips() {
      return db.getAllAsync<ClipRow>('SELECT * FROM clips ORDER BY created_at DESC, id ASC');
    },

    async getAllClipIdsAndPresentState() {
      return db.getAllAsync<{ id: string; audio_state: string }>(
        'SELECT id, audio_state FROM clips ORDER BY id ASC'
      );
    },

    async isTombstoned(id) {
      const row = await db.getFirstAsync<{ id: string }>(
        'SELECT id FROM deleted_clip_ids WHERE id = ?',
        id
      );
      return row !== null;
    },

    async getClipTombstones() {
      return db.getAllAsync<{ id: string; deleted_at: number }>(
        'SELECT id, deleted_at FROM deleted_clip_ids ORDER BY deleted_at ASC, id ASC'
      );
    },

    async getNextQueuedLiveClip(now) {
      return db.getFirstAsync<ClipRow>(
        `SELECT * FROM clips
         WHERE direction = 'sent' AND transfer_state = 'queued' AND audio_state = 'present'
           AND (next_retry_at IS NULL OR next_retry_at <= ?)
         ORDER BY created_at ASC, id ASC
         LIMIT 1`,
        now
      );
    },

    async markSending(id) {
      await db.runAsync(
        "UPDATE clips SET transfer_state = 'sending' WHERE id = ? AND direction = 'sent' AND transfer_state = 'queued'",
        id
      );
    },

    async markMissingFile(id) {
      await db.runAsync(
        `UPDATE clips
         SET audio_state = 'missing', local_uri = NULL, transfer_state = 'failed', last_error = 'FILE_MISSING'
         WHERE id = ?`,
        id
      );
    },

    async markDeliveredIfSent(id, receivedAt) {
      await db.runAsync(
        `UPDATE clips SET transfer_state = 'delivered', delivered_at = ?, last_error = NULL
         WHERE id = ? AND direction = 'sent' AND transfer_state != 'delivered'`,
        receivedAt,
        id
      );
    },

    async scheduleRetryOrFail(id, reason, retryable, fixedBackoffMs, now = Date.now()) {
      const row = await db.getFirstAsync<ClipRow>('SELECT * FROM clips WHERE id = ?', id);
      if (!row) return;
      const attempts = row.attempt_count + 1;
      if (!retryable) {
        await db.runAsync(
          `UPDATE clips SET transfer_state = 'failed', attempt_count = ?, next_retry_at = NULL, last_error = ?
           WHERE id = ?`,
          attempts,
          reason,
          id
        );
        return;
      }
      if (fixedBackoffMs !== undefined) {
        // Pause (e.g. STORAGE_FULL): back off without consuming an attempt.
        await db.runAsync(
          `UPDATE clips SET transfer_state = 'queued', next_retry_at = ?, last_error = ?
           WHERE id = ?`,
          now + fixedBackoffMs,
          reason,
          id
        );
        return;
      }
      if (attempts >= MAX_SEND_ATTEMPTS) {
        await db.runAsync(
          `UPDATE clips SET transfer_state = 'failed', attempt_count = ?, next_retry_at = NULL, last_error = ?
           WHERE id = ?`,
          attempts,
          reason,
          id
        );
        return;
      }
      const backoff = RETRY_BACKOFF_MS[Math.min(attempts - 1, RETRY_BACKOFF_MS.length - 1)];
      await db.runAsync(
        `UPDATE clips SET transfer_state = 'queued', attempt_count = ?, next_retry_at = ?, last_error = ?
         WHERE id = ?`,
        attempts,
        now + backoff,
        reason,
        id
      );
    },

    async resetSendingToQueued() {
      await db.runAsync("UPDATE clips SET transfer_state = 'queued' WHERE transfer_state = 'sending'");
      // Photo instants use the same cooperative teardown helper.
      await db.runAsync("UPDATE media_items SET sync_state = 'queued' WHERE sync_state = 'sending'");
    },

    async markClipAudioMissing(id) {
      await db.runAsync(
        "UPDATE clips SET audio_state = 'missing', local_uri = NULL WHERE id = ?",
        id
      );
    },

    async markClipAudioPresentFromRelink(id, localUri) {
      await db.runAsync(
        `UPDATE clips
         SET audio_state = 'present', local_uri = ?,
             transfer_state = CASE WHEN direction = 'sent' THEN 'delivered' ELSE 'received' END,
             attempt_count = 0, next_retry_at = NULL, last_error = NULL
         WHERE id = ?`,
        localUri,
        id
      );
    },

    async commitReceivedClip(input) {
      const { meta, expectedLocalDirection, localUri, receivedAt } = input;
      let committed = true;
      await db.withExclusiveTransactionAsync(async (txn) => {
        const tomb = await txn.getFirstAsync<{ id: string }>(
          'SELECT id FROM deleted_clip_ids WHERE id = ?',
          meta.id
        );
        if (tomb) {
          // Delete-for-both tombstone wins over an in-flight or late audio commit.
          committed = false;
          return;
        }
        const existing = await txn.getFirstAsync<ClipRow>(
          'SELECT * FROM clips WHERE id = ?',
          meta.id
        );
        const isSent = expectedLocalDirection === 'sent';
        if (existing) {
          // Repair / resync: restore present, preserve is_favorite / played_count / last_played_at.
          await txn.runAsync(
            `UPDATE clips
             SET audio_state = 'present', local_uri = ?, transfer_state = ?,
                 delivered_at = COALESCE(delivered_at, ?),
                 received_at = COALESCE(received_at, ?),
                 memory_note = COALESCE(NULLIF(memory_note, ''), ?),
                 context_tag = CASE WHEN context_tag = '' THEN ? ELSE context_tag END,
                 attempt_count = 0, next_retry_at = NULL, last_error = NULL
             WHERE id = ?`,
            localUri,
            isSent ? 'delivered' : 'received',
            isSent ? receivedAt : null,
            isSent ? null : receivedAt,
            meta.memoryNote,
            meta.contextTag,
            meta.id
          );
        } else {
          await txn.runAsync(
            `INSERT INTO clips (
               id, direction, audio_state, local_uri, file_size_bytes, duration_ms,
               checksum_sha256, context_tag, memory_note, transfer_state,
               attempt_count, next_retry_at, last_error, created_at,
               delivered_at, received_at, is_favorite, played_count, last_played_at,
               mood_tag, time_of_day_tag, is_clip_locked
             ) VALUES (?, ?, 'present', ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?, ?, 0, 0, NULL, ?, ?, 0)`,
            meta.id,
            expectedLocalDirection,
            localUri,
            meta.fileSizeBytes,
            meta.durationMs,
            meta.checksumSha256,
            meta.contextTag,
            meta.memoryNote,
            isSent ? 'delivered' : 'received',
            meta.createdAt,
            isSent ? receivedAt : null,
            isSent ? null : receivedAt,
            DEFAULT_MOOD_TAG,
            timeOfDayForContext(meta.contextTag, meta.createdAt)
          );
        }
        await txn.runAsync('UPDATE couple_profile SET manifest_gen = manifest_gen + 1 WHERE id = 1');
      });
      return committed;
    },

    async deleteClipLocally(id, now) {
      await db.withExclusiveTransactionAsync(async (txn) => {
        await txn.runAsync('DELETE FROM clips WHERE id = ?', id);
        await txn.runAsync(
          'INSERT OR REPLACE INTO deleted_clip_ids (id, deleted_at) VALUES (?, ?)',
          id,
          now
        );
        await txn.runAsync(
          'UPDATE couple_profile SET manifest_gen = manifest_gen + 1, tombstone_gen = tombstone_gen + 1 WHERE id = 1'
        );
      });
    },

    async insertRecordedClip(input) {
      const moodTag = normalizeMoodTag(input.moodTag);
      const timeOfDayTag = normalizeTimeOfDayTag(
        input.timeOfDayTag ?? timeOfDayForContext(input.contextTag, input.createdAt),
        input.createdAt
      );
      await db.withExclusiveTransactionAsync(async (txn) => {
        await txn.runAsync(
          `INSERT INTO clips (
             id, direction, audio_state, local_uri, file_size_bytes, duration_ms,
             checksum_sha256, context_tag, memory_note, transfer_state,
             attempt_count, next_retry_at, last_error, created_at,
             delivered_at, received_at, is_favorite, played_count, last_played_at,
             mood_tag, time_of_day_tag, is_clip_locked
           ) VALUES (?, 'sent', 'present', ?, ?, ?, ?, ?, ?, 'queued', 0, NULL, NULL, ?, NULL, NULL, 0, 0, NULL, ?, ?, 0)`,
          input.id,
          `arsh/vault/${input.id}.m4a`,
          input.fileSizeBytes,
          input.durationMs,
          input.checksumSha256,
          input.contextTag,
          input.memoryNote,
          input.createdAt,
          moodTag,
          timeOfDayTag
        );
        await txn.runAsync('UPDATE couple_profile SET manifest_gen = manifest_gen + 1 WHERE id = 1');
      });
    },

    async setFavorite(id, favorite) {
      // Personal metadata — NEVER bumps manifest_gen.
      await db.runAsync('UPDATE clips SET is_favorite = ? WHERE id = ?', favorite ? 1 : 0, id);
    },

    async recordPlayed(id, now) {
      // Personal metadata — NEVER bumps manifest_gen.
      await db.runAsync(
        'UPDATE clips SET played_count = played_count + 1, last_played_at = ? WHERE id = ?',
        now,
        id
      );
    },

    async retryClipManually(id) {
      await db.runAsync(
        `UPDATE clips SET transfer_state = 'queued', attempt_count = 0, next_retry_at = NULL, last_error = NULL
         WHERE id = ? AND direction = 'sent' AND audio_state = 'present' AND transfer_state = 'failed'`,
        id
      );
    },

    // ---------- Phase 2 keepsake metadata ----------
    async setMoodTag(id, moodTag) {
      await db.runAsync(
        'UPDATE clips SET mood_tag = ? WHERE id = ?',
        normalizeMoodTag(moodTag),
        id
      );
    },

    async setTimeOfDayTag(id, timeOfDayTag) {
      await db.runAsync(
        'UPDATE clips SET time_of_day_tag = ?, context_tag = ? WHERE id = ?',
        normalizeTimeOfDayTag(timeOfDayTag),
        normalizeTimeOfDayTag(timeOfDayTag),
        id
      );
    },

    async setClipLocked(id, locked) {
      await db.runAsync(
        'UPDATE clips SET is_clip_locked = ? WHERE id = ?',
        locked ? 1 : 0,
        id
      );
    },

    async getMixPresets() {
      return db.getAllAsync<MixPresetRow>(
        'SELECT * FROM mix_presets ORDER BY created_at_ms ASC, id ASC'
      );
    },

    async createMixPreset(input) {
      const title = input.title.replace(/\s+/g, ' ').trim().slice(0, 64);
      if (!title) throw new Error('INVALID_PRESET_TITLE');
      const moodFilters = (input.moodFilters ?? []).filter(isMoodTag);
      const moodCsv = moodFilters.join(',').slice(0, 128);
      const photoDuration = Math.min(30, Math.max(1, Math.trunc(input.photoDurationSec ?? 5)));
      const audioPause = Math.min(30, Math.max(1, Math.trunc(input.audioPauseSec ?? 2)));
      const createdAt = input.createdAtMs ?? Date.now();
      await db.runAsync(
        `INSERT INTO mix_presets (
           title, include_voice, include_video, include_photo, favorites_only, partner_only,
           mood_filter_csv, shuffle, photo_duration_sec, audio_pause_sec, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        title,
        input.includeVoice === false ? 0 : 1,
        input.includeVideo ? 1 : 0,
        input.includePhoto ? 1 : 0,
        input.favoritesOnly ? 1 : 0,
        input.partnerOnly ? 1 : 0,
        moodCsv,
        input.shuffle === false ? 0 : 1,
        photoDuration,
        audioPause,
        createdAt
      );
      const row = await db.getFirstAsync<MixPresetRow>(
        'SELECT * FROM mix_presets WHERE id = last_insert_rowid()'
      );
      if (!row) throw new Error('PRESET_INSERT_FAILED');
      return row;
    },

    async deleteMixPreset(id) {
      await db.runAsync('DELETE FROM mix_presets WHERE id = ?', id);
    },

    // ---------- Phase 3 local media vault ----------
    async getAllMediaItems() {
      return db.getAllAsync<MediaItemRow>(
        'SELECT * FROM media_items ORDER BY created_at_ms DESC, id ASC'
      );
    },

    async getMediaItemById(id) {
      return db.getFirstAsync<MediaItemRow>('SELECT * FROM media_items WHERE id = ?', id);
    },

    async insertMediaItem(input) {
      const id = String(input.id).toLowerCase();
      if (!isSafeUuidV4(id)) throw new Error('INVALID_MEDIA_ID');
      if (input.mediaType !== 'photo' && input.mediaType !== 'video') {
        throw new Error('INVALID_MEDIA_TYPE');
      }
      if (input.direction !== 'sent' && input.direction !== 'received') {
        throw new Error('INVALID_MEDIA_DIRECTION');
      }
      const parsedName = parseMediaFileName(input.fileName, id);
      if (!parsedName) throw new Error('INVALID_MEDIA_FILE_NAME');
      if (input.fileName.toLowerCase() !== buildMediaFileName(id, parsedName.extension)) {
        throw new Error('INVALID_MEDIA_FILE_NAME');
      }
      if (
        (parsedName.extension === 'mp4' || parsedName.extension === 'webm') !==
        (input.mediaType === 'video')
      ) {
        throw new Error('INVALID_MEDIA_TYPE');
      }
      if (
        !Number.isInteger(input.fileSizeBytes) ||
        input.fileSizeBytes < 1 ||
        input.fileSizeBytes > MAX_MEDIA_FILE_BYTES
      ) {
        throw new Error('INVALID_MEDIA_SIZE');
      }
      if (!isSha256Hex(input.checksumSha256)) throw new Error('INVALID_MEDIA_CHECKSUM');
      if (
        !Number.isFinite(input.durationMs) ||
        input.durationMs < 0 ||
        input.durationMs > MAX_MEDIA_DURATION_MS
      ) {
        throw new Error('INVALID_MEDIA_DURATION');
      }
      if (!Number.isFinite(input.createdAtMs)) throw new Error('INVALID_MEDIA_TIMESTAMP');
      const createdAtMs = Math.trunc(input.createdAtMs);
      const importedAtMs = Math.trunc(input.importedAtMs ?? Date.now());
      if (!Number.isFinite(importedAtMs)) throw new Error('INVALID_MEDIA_TIMESTAMP');
      const note = String(input.note ?? '').trim().slice(0, 120);
      const moodTag = normalizeMoodTag(input.moodTag);
      const timeOfDayTag = normalizeTimeOfDayTag(input.timeOfDayTag, createdAtMs);
      const syncState: MediaSyncState = input.syncState ?? 'local_only';
      if (!(MEDIA_SYNC_STATES as readonly string[]).includes(syncState)) {
        throw new Error('INVALID_MEDIA_SYNC_STATE');
      }
      const sentAt = input.sentAt === undefined || input.sentAt === null ? null : Math.trunc(input.sentAt);
      const receivedAt =
        input.receivedAt === undefined || input.receivedAt === null ? null : Math.trunc(input.receivedAt);
      if (sentAt !== null && !Number.isFinite(sentAt)) throw new Error('INVALID_MEDIA_TIMESTAMP');
      if (receivedAt !== null && !Number.isFinite(receivedAt)) {
        throw new Error('INVALID_MEDIA_TIMESTAMP');
      }
      const nextRetryAt =
        input.nextRetryAt === undefined || input.nextRetryAt === null
          ? null
          : Math.trunc(input.nextRetryAt);
      if (nextRetryAt !== null && !Number.isFinite(nextRetryAt)) {
        throw new Error('INVALID_MEDIA_TIMESTAMP');
      }
      await db.runAsync(
        `INSERT INTO media_items (
           id, media_type, direction, file_name, file_size_bytes, checksum_sha256,
           duration_ms, note, mood_tag, time_of_day_tag, is_favorite, is_clip_locked,
           created_at_ms, imported_at_ms, sync_state, sent_at, received_at, is_muted,
           next_retry_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.mediaType,
        input.direction,
        input.fileName.toLowerCase(),
        input.fileSizeBytes,
        input.checksumSha256.toLowerCase(),
        Math.trunc(input.durationMs),
        note,
        moodTag,
        timeOfDayTag,
        input.isFavorite ? 1 : 0,
        input.isClipLocked ? 1 : 0,
        createdAtMs,
        importedAtMs,
        syncState,
        sentAt,
        receivedAt,
        input.isMuted ? 1 : 0,
        nextRetryAt
      );
      const row = await db.getFirstAsync<MediaItemRow>(
        'SELECT * FROM media_items WHERE id = ?',
        id
      );
      if (!row) throw new Error('MEDIA_INSERT_FAILED');
      return row;
    },

    async updateMediaItemMetadata(id, patch) {
      const row = await db.getFirstAsync<MediaItemRow>(
        'SELECT * FROM media_items WHERE id = ?',
        id
      );
      if (!row) return null;
      const nextNote =
        patch.note === undefined ? row.note : String(patch.note).trim().slice(0, 120);
      const nextMood = patch.moodTag === undefined ? row.mood_tag : normalizeMoodTag(patch.moodTag);
      const nextTime =
        patch.timeOfDayTag === undefined
          ? row.time_of_day_tag
          : normalizeTimeOfDayTag(patch.timeOfDayTag, row.created_at_ms);
      const nextFavorite =
        patch.isFavorite === undefined ? row.is_favorite : patch.isFavorite ? 1 : 0;
      const nextLocked =
        patch.isClipLocked === undefined ? row.is_clip_locked : patch.isClipLocked ? 1 : 0;
      // Personal metadata only: never bumps manifest_gen and never syncs.
      await db.runAsync(
        `UPDATE media_items
         SET note = ?, mood_tag = ?, time_of_day_tag = ?, is_favorite = ?, is_clip_locked = ?
         WHERE id = ?`,
        nextNote,
        nextMood,
        nextTime,
        nextFavorite,
        nextLocked,
        id
      );
      return db.getFirstAsync<MediaItemRow>('SELECT * FROM media_items WHERE id = ?', id);
    },

    async deleteMediaItem(id, fs) {
      const row = await db.getFirstAsync<MediaItemRow>(
        'SELECT * FROM media_items WHERE id = ?',
        id
      );
      if (!row) return false;
      // Delete DB metadata first (like reclaim), then unlink only a strictly
      // validated `kiss_<uuid>.<ext>` basename inside arsh/kisses.
      await db.runAsync('DELETE FROM media_items WHERE id = ?', id);
      if (isValidMediaFileName(row.file_name, row.id)) {
        try {
          await fs.deleteIfExists(MEDIA_DIR_NAME, row.file_name);
        } catch {
          // Best-effort cleanup; row is already gone so no UI ghost remains.
        }
      }
      return true;
    },

    async isMediaTombstoned(rawId) {
      const id = String(rawId).toLowerCase();
      const row = await db.getFirstAsync<{ id: string }>(
        'SELECT id FROM deleted_media_ids WHERE id = ?',
        id
      );
      return row !== null;
    },

    async getMediaTombstones() {
      return db.getAllAsync<{ id: string; deleted_at: number }>(
        'SELECT id, deleted_at FROM deleted_media_ids ORDER BY deleted_at ASC, id ASC'
      );
    },

    async deleteMediaItemWithTombstone(rawId, now, fs) {
      const id = String(rawId).toLowerCase();
      if (!isSafeUuidV4(id)) return false;
      const row = await db.getFirstAsync<MediaItemRow>(
        'SELECT * FROM media_items WHERE id = ?',
        id
      );
      await db.withExclusiveTransactionAsync(async (txn) => {
        await txn.runAsync('DELETE FROM media_items WHERE id = ?', id);
        await txn.runAsync(
          'INSERT OR REPLACE INTO deleted_media_ids (id, deleted_at) VALUES (?, ?)',
          id,
          Math.trunc(now)
        );
      });
      const names =
        row && isValidMediaFileName(row.file_name, row.id)
          ? [row.file_name]
          : [`kiss_${id}.jpg`, `kiss_${id}.mp4`];
      for (const name of names) {
        try {
          await fs.deleteIfExists(MEDIA_DIR_NAME, name);
        } catch {
          // Best-effort cleanup; tombstone already blocks resurrection.
        }
      }
      return row !== null;
    },

    async getMediaStorageBytes() {
      const row = await db.getFirstAsync<{ total: number }>(
        'SELECT COALESCE(SUM(file_size_bytes), 0) AS total FROM media_items'
      );
      return row?.total ?? 0;
    },

    async getNextQueuedPhotoInstant(now) {
      return db.getFirstAsync<MediaItemRow>(
        `SELECT * FROM media_items
         WHERE media_type IN ('photo', 'video') AND direction = 'sent' AND sync_state = 'queued'
           AND (next_retry_at IS NULL OR next_retry_at <= ?)
         ORDER BY created_at_ms ASC, id ASC
         LIMIT 1`,
        now
      );
    },

    async markMediaSending(id) {
      await db.runAsync(
        `UPDATE media_items SET sync_state = 'sending'
         WHERE id = ? AND media_type IN ('photo', 'video') AND direction = 'sent' AND sync_state = 'queued'`,
        id
      );
    },

    async markMediaDeliveredIfSent(id, sentAt) {
      await db.runAsync(
        `UPDATE media_items
         SET sync_state = 'delivered', sent_at = ?, next_retry_at = NULL, last_error = NULL
         WHERE id = ? AND direction = 'sent' AND sync_state != 'delivered'`,
        sentAt,
        id
      );
    },

    async scheduleMediaRetryOrFail(id, reason, retryable, fixedBackoffMs, now = Date.now()) {
      const row = await db.getFirstAsync<MediaItemRow>(
        'SELECT * FROM media_items WHERE id = ?',
        id
      );
      if (!row) return;
      const attempts = row.attempt_count + 1;
      if (!retryable) {
        await db.runAsync(
          `UPDATE media_items
           SET sync_state = 'failed', attempt_count = ?, next_retry_at = NULL, last_error = ?
           WHERE id = ?`,
          attempts,
          reason,
          id
        );
        return;
      }
      if (fixedBackoffMs !== undefined) {
        // Pause (e.g. STORAGE_FULL): back off without consuming an attempt.
        await db.runAsync(
          `UPDATE media_items SET sync_state = 'queued', next_retry_at = ?, last_error = ?
           WHERE id = ?`,
          now + fixedBackoffMs,
          reason,
          id
        );
        return;
      }
      if (attempts >= MAX_SEND_ATTEMPTS) {
        await db.runAsync(
          `UPDATE media_items
           SET sync_state = 'failed', attempt_count = ?, next_retry_at = NULL, last_error = ?
           WHERE id = ?`,
          attempts,
          reason,
          id
        );
        return;
      }
      const backoff = RETRY_BACKOFF_MS[Math.min(attempts - 1, RETRY_BACKOFF_MS.length - 1)];
      await db.runAsync(
        `UPDATE media_items
         SET sync_state = 'queued', attempt_count = ?, next_retry_at = ?, last_error = ?
         WHERE id = ?`,
        attempts,
        now + backoff,
        reason,
        id
      );
    },

    async resetMediaSendingToQueued() {
      await db.runAsync(
        "UPDATE media_items SET sync_state = 'queued' WHERE sync_state = 'sending'"
      );
    },

    async retryMediaItemManually(id) {
      await db.runAsync(
        `UPDATE media_items
         SET sync_state = 'queued', attempt_count = 0, next_retry_at = NULL, last_error = NULL
         WHERE id = ? AND media_type IN ('photo', 'video') AND direction = 'sent' AND sync_state = 'failed'`,
        id
      );
    },

    async commitReceivedPhotoInstant(input) {
      return api.commitReceivedMediaInstant({
        ...input,
        mediaType: 'photo',
        durationMs: 0,
        isMuted: false,
      });
    },

    async commitReceivedMediaInstant(input) {
      const id = String(input.id).toLowerCase();
      if (!isSafeUuidV4(id)) throw new Error('INVALID_MEDIA_ID');
      if (input.mediaType !== 'photo' && input.mediaType !== 'video') {
        throw new Error('INVALID_MEDIA_TYPE');
      }
      const extension = input.mediaType === 'photo' ? 'jpg' : 'mp4';
      const fileName = `kiss_${id}.${extension}`;
      if (!isSha256Hex(input.checksumSha256)) throw new Error('INVALID_MEDIA_CHECKSUM');
      const maxBytes =
        input.mediaType === 'photo' ? MAX_MEDIA_FILE_BYTES : MAX_MEDIA_FILE_BYTES;
      if (
        !Number.isInteger(input.fileSizeBytes) ||
        input.fileSizeBytes < 1 ||
        input.fileSizeBytes > maxBytes
      ) {
        throw new Error('INVALID_MEDIA_SIZE');
      }
      if (!Number.isFinite(input.createdAtMs) || !Number.isFinite(input.receivedAt)) {
        throw new Error('INVALID_MEDIA_TIMESTAMP');
      }
      const durationMs = input.mediaType === 'photo' ? 0 : Math.trunc(input.durationMs);
      if (
        !Number.isFinite(durationMs) ||
        durationMs < 0 ||
        durationMs > MAX_MEDIA_DURATION_MS
      ) {
        throw new Error('INVALID_MEDIA_DURATION');
      }
      const createdAtMs = Math.trunc(input.createdAtMs);
      const receivedAt = Math.trunc(input.receivedAt);
      const note = String(input.note ?? '').trim().slice(0, 120);
      const moodTag = normalizeMoodTag(input.moodTag);
      const timeOfDayTag = normalizeTimeOfDayTag(input.timeOfDayTag, createdAtMs);
      const isMuted = input.isMuted === true ? 1 : 0;
      let committed = true;
      await db.withExclusiveTransactionAsync(async (txn) => {
        const tomb = await txn.getFirstAsync<{ id: string }>(
          'SELECT id FROM deleted_media_ids WHERE id = ?',
          id
        );
        if (tomb) {
          // Delete-for-both tombstone wins over an in-flight or late chunk commit.
          committed = false;
          return;
        }
        const existing = await txn.getFirstAsync<MediaItemRow>(
          'SELECT * FROM media_items WHERE id = ?',
          id
        );
        if (existing) {
          if (
            existing.direction !== 'received' ||
            existing.media_type !== input.mediaType ||
            existing.checksum_sha256.toLowerCase() !== input.checksumSha256.toLowerCase()
          ) {
            throw new Error('MEDIA_ID_CONFLICT');
          }
          // Duplicate delivery: keep the existing row and its local edits.
          return;
        }
        await txn.runAsync(
          `INSERT INTO media_items (
             id, media_type, direction, file_name, file_size_bytes, checksum_sha256,
             duration_ms, note, mood_tag, time_of_day_tag, is_favorite, is_clip_locked,
             created_at_ms, imported_at_ms, sync_state, sent_at, received_at, is_muted
           ) VALUES (?, ?, 'received', ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, 'delivered', NULL, ?, ?)`,
          id,
          input.mediaType,
          fileName,
          input.fileSizeBytes,
          input.checksumSha256.toLowerCase(),
          durationMs,
          note,
          moodTag,
          timeOfDayTag,
          createdAtMs,
          receivedAt,
          receivedAt,
          isMuted
        );
      });
      return committed;
    },

    // ---------- manifest ----------
    async readManifestSnapshot() {
      let manifestGen = 1;
      let clips: ClipRow[] = [];
      // Single exclusive read transaction: manifest_gen + all clips frozen together.
      await db.withExclusiveTransactionAsync(async (txn) => {
        const p = await txn.getFirstAsync<{ manifest_gen: number }>(
          'SELECT manifest_gen FROM couple_profile WHERE id = 1'
        );
        manifestGen = p?.manifest_gen ?? 1;
        clips = await txn.getAllAsync<ClipRow>('SELECT * FROM clips ORDER BY id ASC');
      });
      return { manifestGen, clips };
    },

    async applyRemoteSnapshot(entries, relinkedIds = []) {
      const wantMissingIds: string[] = [];
      const wantRepairIds: string[] = [];
      const relinkedSet = new Set(relinkedIds);
      let bumped = false;

      await db.withExclusiveTransactionAsync(async (txn) => {
        for (const e of entries) {
          // Row 7: Directional tombstone — ignore completely, never resurrect!
          const tomb = await txn.getFirstAsync<{ id: string }>(
            'SELECT id FROM deleted_clip_ids WHERE id = ?',
            e.id
          );
          if (tomb) continue;

          const localDir: ClipDirection =
            e.originDirection === 'originally_from_peer' ? 'sent' : 'received';
          const existing = await txn.getFirstAsync<ClipRow>(
            'SELECT * FROM clips WHERE id = ?',
            e.id
          );
          const relinked = relinkedSet.has(e.id);

          if (!existing) {
            // Rows 1 & 2: no local row, no tombstone.
            await txn.runAsync(
              `INSERT INTO clips (
                 id, direction, audio_state, local_uri, file_size_bytes, duration_ms,
                 checksum_sha256, context_tag, memory_note, transfer_state,
                 attempt_count, next_retry_at, last_error, created_at,
                 delivered_at, received_at, is_favorite, played_count, last_played_at,
                 mood_tag, time_of_day_tag, is_clip_locked
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?, ?, 0, 0, NULL, ?, ?, 0)`,
              e.id,
              localDir,
              relinked ? 'present' : 'missing',
              relinked ? `arsh/vault/${e.id}.m4a` : null,
              e.fileSizeBytes,
              e.durationMs,
              e.checksumSha256,
              e.contextTag,
              e.memoryNote,
              localDir === 'sent' ? 'delivered' : 'received',
              e.createdAt,
              e.deliveredAt,
              e.receivedAt,
              DEFAULT_MOOD_TAG,
              timeOfDayForContext(e.contextTag, e.createdAt)
            );
            bumped = true;
            if (!relinked && e.peerHasPlayableAudio) wantMissingIds.push(e.id);
            continue;
          }

          // Row 6: intentional reclaim is never re-downloaded.
          if (existing.audio_state === 'reclaimed') continue;

          // Never overwrite conflicting local direction or checksum.
          if (existing.direction !== localDir || existing.checksum_sha256 !== e.checksumSha256) {
            continue;
          }

          if (existing.audio_state === 'present') {
            // Row 5: keep local file untouched; merge nullable timestamps only.
            await txn.runAsync(
              `UPDATE clips
               SET delivered_at = COALESCE(delivered_at, ?),
                   received_at  = COALESCE(received_at, ?)
               WHERE id = ?`,
              e.deliveredAt,
              e.receivedAt,
              e.id
            );
            continue;
          }

          // Rows 3 & 4: local 'missing' -> fill blank shared metadata.
          if (relinked) {
            await txn.runAsync(
              `UPDATE clips
               SET audio_state = 'present', local_uri = ?,
                   transfer_state = CASE WHEN direction = 'sent' THEN 'delivered' ELSE 'received' END,
                   memory_note = COALESCE(NULLIF(memory_note, ''), ?),
                   context_tag = CASE WHEN context_tag = '' THEN ? ELSE context_tag END,
                   delivered_at = COALESCE(delivered_at, ?),
                   received_at = COALESCE(received_at, ?),
                   attempt_count = 0, next_retry_at = NULL, last_error = NULL
               WHERE id = ?`,
              `arsh/vault/${e.id}.m4a`,
              e.memoryNote,
              e.contextTag,
              e.deliveredAt,
              e.receivedAt,
              e.id
            );
            continue;
          }
          await txn.runAsync(
            `UPDATE clips
             SET memory_note = COALESCE(NULLIF(memory_note, ''), ?),
                 context_tag = CASE WHEN context_tag = '' THEN ? ELSE context_tag END,
                 delivered_at = COALESCE(delivered_at, ?),
                 received_at = COALESCE(received_at, ?)
             WHERE id = ?`,
            e.memoryNote,
            e.contextTag,
            e.deliveredAt,
            e.receivedAt,
            e.id
          );
          if (e.peerHasPlayableAudio) wantRepairIds.push(e.id);
        }

        if (bumped) {
          await txn.runAsync('UPDATE couple_profile SET manifest_gen = manifest_gen + 1 WHERE id = 1');
        }
      });

      return { wantMissingIds, wantRepairIds, relinkedIds: [...relinkedSet] };
    },

    // ---------- Phase 3 backup / restore / reclaim / clear ----------
    async getExistingVaultClipIds() {
      const rows = await db.getAllAsync<{ id: string }>(
        "SELECT id FROM clips WHERE audio_state = 'present' ORDER BY id ASC"
      );
      return rows.map((r) => r.id);
    },

    async commitRestoredMetadata(clips, tombstones, fs) {
      // Precompute actual vault presence before opening the single SQLite tx.
      const vaultPresent = new Set<string>();
      for (const c of clips) {
        if (c.audio_state !== 'present') continue;
        const id = String(c.id).toLowerCase();
        try {
          if (await fs.exists('vault', `${id}.m4a`)) vaultPresent.add(id);
        } catch {
          // Treat unreadable/missing as missing audio.
        }
      }
      await db.withExclusiveTransactionAsync(async (txn) => {
        const tombstoneIds = new Set<string>();
        for (const t of tombstones) {
          const id = String(t.id).toLowerCase();
          tombstoneIds.add(id);
          await txn.runAsync(
            'INSERT OR IGNORE INTO deleted_clip_ids (id, deleted_at) VALUES (?, ?)',
            id,
            t.deleted_at
          );
        }
        const filtered = clips.filter((c) => !tombstoneIds.has(String(c.id).toLowerCase()));
        await insertOrIgnoreClips(txn, filtered, vaultPresent);
        await txn.runAsync(
          'UPDATE couple_profile SET manifest_gen = manifest_gen + 1 WHERE id = 1'
        );
      });
    },

    async reclaimClipsOlderThan(cutoffMs, fs) {
      const rows = await db.getAllAsync<{ id: string }>(
        "SELECT id FROM clips WHERE audio_state = 'present' AND created_at < ? ORDER BY created_at ASC, id ASC",
        cutoffMs
      );
      if (rows.length === 0) return 0;
      const candidateIds = rows.map((r) => r.id);
      // Mark reclaimed in SQLite FIRST so a crash before unlink never flips rows
      // to 'missing' and triggers an unintended re-download from the partner.
      await db.withExclusiveTransactionAsync(async (txn) => {
        for (const id of candidateIds) {
          await txn.runAsync(
            "UPDATE clips SET audio_state = 'reclaimed', local_uri = NULL WHERE id = ? AND audio_state = 'present'",
            id
          );
        }
        await txn.runAsync(
          'UPDATE couple_profile SET manifest_gen = manifest_gen + 1 WHERE id = 1'
        );
      });
      for (const id of candidateIds) {
        try {
          await fs.deleteIfExists('vault', `${id}.m4a`);
        } catch {
          // Best-effort cleanup; row is already safely marked 'reclaimed'.
        }
      }
      return candidateIds.length;
    },

    async reclaimOldClips(cutoffMs, fs) {
      return this.reclaimClipsOlderThan(cutoffMs, fs);
    },

    async clearLocalJar(fs) {
      await fs.clearDir('vault');
      await fs.clearDir('kisses');
      await fs.clearDir('tmp/transfers');
      await fs.clearDir('quarantine');
      await fs.clearDir('restore_staging');
      await db.withExclusiveTransactionAsync(async (txn) => {
        await txn.runAsync('DELETE FROM clips');
        await txn.runAsync('DELETE FROM media_items');
        await txn.runAsync('DELETE FROM deleted_clip_ids');
        await txn.runAsync('DELETE FROM deleted_media_ids');
        await txn.runAsync(
          'UPDATE couple_profile SET manifest_gen = manifest_gen + 1, tombstone_gen = 0 WHERE id = 1'
        );
      });
    },

    async exportBackupPayload(myName, partnerName, pairingVersion, fs) {
      const rows = await db.getAllAsync<ClipRow>(
        'SELECT * FROM clips ORDER BY created_at ASC, id ASC'
      );
      const clips: BackupClip[] = [];
      const audioFiles = new Map<string, Uint8Array>();
      for (const row of rows) {
        let audioState: BackupClip['audio_state'] = row.audio_state;
        if (row.audio_state === 'present') {
          try {
            const bytes = await fs.readBytes('vault', `${row.id}.m4a`);
            if (bytes.byteLength >= 1 && bytes.byteLength <= MAX_AUDIO_FILE_BYTES) {
              audioFiles.set(row.id, bytes);
              audioState = 'present';
            } else {
              audioState = 'missing';
            }
          } catch {
            audioState = 'missing';
          }
        }
        clips.push({
          id: row.id,
          direction: row.direction,
          audio_state: audioState,
          file_size_bytes: row.file_size_bytes,
          duration_ms: row.duration_ms,
          checksum_sha256: row.checksum_sha256,
          context_tag: row.context_tag,
          memory_note: row.memory_note,
          created_at: row.created_at,
          delivered_at: row.delivered_at,
          received_at: row.received_at,
          is_favorite: row.is_favorite,
          played_count: row.played_count,
          last_played_at: row.last_played_at,
          mood_tag: normalizeMoodTag(row.mood_tag),
          time_of_day_tag: normalizeTimeOfDayTag(row.time_of_day_tag, row.created_at),
          is_clip_locked: row.is_clip_locked ? 1 : 0,
        });
      }
      const tombstones = await db.getAllAsync<{ id: string; deleted_at: number }>(
        'SELECT id, deleted_at FROM deleted_clip_ids ORDER BY deleted_at ASC, id ASC'
      );
      return {
        manifest: {
          version: 1,
          exportedAt: Date.now(),
          myName,
          partnerName,
          pairingVersion,
        },
        clips,
        tombstones,
        audioFiles,
      };
    },

    async readBackupPayload(myName, partnerName, pairingVersion, fs) {
      return this.exportBackupPayload(myName, partnerName, pairingVersion, fs);
    },

    // ---------- maintenance ----------
    async runDbColdStartCleanup(now = Date.now()) {
      const nonceCutoff = now - 10 * 60_000;
      await db.withExclusiveTransactionAsync(async (txn) => {
        await txn.runAsync('DELETE FROM seen_nonces WHERE seen_at < ?', nonceCutoff);
        await txn.runAsync("UPDATE clips SET transfer_state = 'queued' WHERE transfer_state = 'sending'");
      });
    },

    async getAudioStorageBytes() {
      const row = await db.getFirstAsync<{ total: number }>(
        "SELECT COALESCE(SUM(CASE WHEN audio_state = 'present' THEN file_size_bytes ELSE 0 END), 0) AS total FROM clips"
      );
      return row?.total ?? 0;
    },

    async close() {
      try {
        await (db as unknown as { closeAsync?: () => Promise<void> }).closeAsync?.();
      } catch {
        // best effort
      }
    },
  };

  return api;
}

/**
 * Idempotent metadata insert used by journal-first restore. The caller owns the
 * surrounding SQLite transaction; vault file existence was checked before it.
 */
export async function insertOrIgnoreClips(
  txn: Pick<SQLite.SQLiteDatabase, 'runAsync'>,
  clips: BackupPayload['clips'],
  vaultPresentIds: Set<string>
): Promise<void> {
  for (const c of clips) {
    const id = String(c.id).toLowerCase();
    const audioState: BackupClip['audio_state'] =
      c.audio_state === 'reclaimed'
        ? 'reclaimed'
        : c.audio_state === 'present' && vaultPresentIds.has(id)
          ? 'present'
          : 'missing';
    const localUri = audioState === 'present' ? `arsh/vault/${id}.m4a` : null;
    const transferState =
      c.direction === 'received' ? 'received' : c.delivered_at !== null ? 'delivered' : 'queued';
    const moodTag = normalizeMoodTag(c.mood_tag);
    const timeOfDayTag = normalizeTimeOfDayTag(
      c.time_of_day_tag ?? timeOfDayFromLegacyContextTag(c.context_tag),
      c.created_at
    );
    await txn.runAsync(
      `INSERT OR IGNORE INTO clips (
         id, direction, audio_state, local_uri, file_size_bytes, duration_ms,
         checksum_sha256, context_tag, memory_note, transfer_state,
         attempt_count, next_retry_at, last_error, created_at,
         delivered_at, received_at, is_favorite, played_count, last_played_at,
         mood_tag, time_of_day_tag, is_clip_locked
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      c.direction,
      audioState,
      localUri,
      c.file_size_bytes,
      c.duration_ms,
      c.checksum_sha256,
      c.context_tag,
      c.memory_note,
      transferState,
      c.created_at,
      c.delivered_at,
      c.received_at,
      c.is_favorite ? 1 : 0,
      c.played_count,
      c.last_played_at,
      moodTag,
      timeOfDayTag,
      c.is_clip_locked ? 1 : 0
    );
  }
}

// ============================================================================
// Production singleton
// ============================================================================

let _db: SQLite.SQLiteDatabase | null = null;
let _dbInitPromise: Promise<SQLite.SQLiteDatabase> | null = null;
let _api: ArshDbApi | null = null;

export async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (_db) return _db;
  if (!_dbInitPromise) {
    _dbInitPromise = (async () => {
      const dbDir = ensureDir(DIR_NAMES.db);
      const db = await SQLite.openDatabaseAsync('arsh.db', {}, dbDir.uri);
      await initSchema(db);
      _db = db;
      return db;
    })().finally(() => {
      _dbInitPromise = null;
    });
  }
  return _dbInitPromise;
}

export async function getDbApi(): Promise<ArshDbApi> {
  if (_api) return _api;
  _api = await createArshDbApi(await getDb());
  return _api;
}

/** Test-only hook to drop the cached handle (closes the underlying db). */
export async function resetDbHandleForTests(): Promise<void> {
  if (_api) await _api.close();
  else if (_db) {
    try {
      await (_db as unknown as { closeAsync?: () => Promise<void> }).closeAsync?.();
    } catch {
      // ignore
    }
  }
  _api = null;
  _db = null;
}

// ---------- singleton wrappers (used by Phase 1 pairing code) ----------

export async function runDbColdStartCleanup(now = Date.now()): Promise<void> {
  return (await getDbApi()).runDbColdStartCleanup(now);
}

export async function getAudioStorageBytes(): Promise<number> {
  return (await getDbApi()).getAudioStorageBytes();
}

export async function isNonceSeen(nonce: string): Promise<boolean> {
  return (await getDbApi()).isNonceSeen(nonce);
}

export async function rememberNonce(nonce: string, now = Date.now()): Promise<void> {
  return (await getDbApi()).rememberNonce(nonce, now);
}

export async function getCoupleProfile(): Promise<CoupleProfileRow | null> {
  return (await getDbApi()).getCoupleProfile();
}

export async function upsertCoupleProfile(p: Parameters<ArshDbApi['upsertCoupleProfile']>[0]): Promise<void> {
  return (await getDbApi()).upsertCoupleProfile(p);
}

export async function setPartnerDeviceId(partnerDeviceId: string): Promise<void> {
  return (await getDbApi()).setPartnerDeviceId(partnerDeviceId);
}

export async function markLocalCodesConfirmed(): Promise<PairingVerificationState> {
  return (await getDbApi()).markLocalCodesConfirmed();
}

export async function applyPartnerSafetyConfirm(): Promise<PairingVerificationState> {
  return (await getDbApi()).applyPartnerSafetyConfirm();
}

export async function markSafetyMismatch(): Promise<void> {
  return (await getDbApi()).markSafetyMismatch();
}

export async function bumpManifestGen(): Promise<number> {
  return (await getDbApi()).bumpManifestGen();
}
