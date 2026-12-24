// Wire + local model contracts (spec §4, §7, §8). Character-for-character with
// the Worker/DO validation and DataChannel wire frames.

export const WIRE_PROTOCOL_VERSION = 1 as const;
export const DATA_CHANNEL_LABEL = 'arsh-sync-v1' as const;
export const MAX_JSON_FRAME_BYTES = 65_536;
export const MAX_MANIFEST_PAGE_BYTES = 61_440; // Safe 60 KB serialized UTF-8 cap
export const MAX_MANIFEST_PAGE_ENTRIES = 400; // Secondary hard cap
export const MAX_AUDIO_FILE_BYTES = 262_144; // 256 KB
export const MAX_AUDIO_CHUNK_BYTES = 16_384; // 16 KB
export const MIN_BINARY_FRAME_BYTES = 38; // 1B ver + 36B UUID + 1B payload
export const MAX_BINARY_FRAME_BYTES = 16_421; // 1B ver + 36B UUID + 16,384B payload

export const MAX_DURATION_MS = 8_500;
export const MIN_DURATION_MS = 500;
export const MAX_MEMORY_NOTE_CHARS = 120;
export const MAX_CONTEXT_TAG_CHARS = 64;
export const MAX_MANIFEST_WANT_IDS = 500;
export const FREE_SPACE_BUFFER_BYTES = 10_485_760; // 10 MB safety headroom
export const ACK_TIMEOUT_MS = 10_000;
export const DC_BUFFERED_LOW_THRESHOLD = 65_536; // 64 KB
export const DC_BUFFERED_PAUSE_THRESHOLD = 131_072; // 128 KB
export const RETRY_BACKOFF_MS = [5_000, 15_000, 45_000, 120_000] as const;
export const MAX_SEND_ATTEMPTS = 5;
export const MAX_MANIFEST_FOLLOW_UPS = 2;
export const MANIFEST_COOLDOWN_MS = 5_000;
export const TEARDOWN_WAIT_MS = 1_500;
export const QUARANTINE_PURGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export type ClipDirection = 'sent' | 'received';
export type OriginDirection = 'sent_by_sender' | 'originally_from_peer';
export type AudioState = 'present' | 'reclaimed' | 'missing';
export type TransferState = 'queued' | 'sending' | 'delivered' | 'failed' | 'received';
export type PairingVerificationState = 'unverified' | 'local_confirmed' | 'verified' | 'mismatch';
export type RegistrationOpState = 'prepared' | 'registering' | 'registered_local_commit_pending';

/** Phase 2 keepsake tags (local metadata; never part of the V1 wire frame). */
export const MOOD_TAGS = [
  'GOODNIGHT',
  'BIG_KISS',
  'MISS_YOU',
  'GIGGLES',
  'MORNING',
  'FOREVER',
] as const;
export type MoodTag = (typeof MOOD_TAGS)[number];

export const TIME_OF_DAY_TAGS = ['Morning', 'Afternoon', 'Evening', 'Late Night'] as const;
export type TimeOfDayTag = (typeof TIME_OF_DAY_TAGS)[number];

/** Phase 3 local media vault (photos/videos stay local; parcels are explicit). */
export const MEDIA_TYPES = ['photo', 'video'] as const;
export type MediaType = (typeof MEDIA_TYPES)[number];

export const ALLOWED_MEDIA_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'mp4', 'webm'] as const;
export type MediaExtension = 'jpg' | 'jpeg' | 'png' | 'webp' | 'mp4' | 'webm';
/** Canonical extension stored on disk (jpeg is normalized to jpg). */
export type CanonicalMediaExtension = Exclude<MediaExtension, 'jpeg'>;

export const MAX_MEDIA_FILE_BYTES = 50 * 1024 * 1024; // 50 MiB per item (reference cap)
export const MAX_MEDIA_TOTAL_BYTES = 250 * 1024 * 1024; // 250 MiB per parcel vault
export const MAX_MEDIA_DURATION_MS = 3_600_000; // 1 hour safety bound for video metadata
export const MAX_MEDIA_NOTE_CHARS = 120;

/**
 * Phase 3.1 photo instants: captured photos are normalized to a 1440 px
 * longest edge and JPEG-reencoded before transfer. 8 MiB is a generous ceiling
 * for a few hundred KB normal capture while bounding receiver RAM allocation.
 */
export const MAX_PHOTO_INSTANT_BYTES = 8 * 1024 * 1024;
export const PHOTO_INSTANT_MAX_EDGE = 1440;
export const PHOTO_INSTANT_JPEG_QUALITY = 0.82;

/**
 * Phase 3.1 Moments: short videos recorded at 720p, 1–30 s, capped by the
 * existing 50 MiB vault item ceiling and transferred over the same 16 KB
 * chunk framing as photos/audio.
 */
export const MAX_VIDEO_INSTANT_BYTES = MAX_MEDIA_FILE_BYTES;
export const VIDEO_INSTANT_MIN_MS = 1_000;
export const VIDEO_INSTANT_MAX_MS = 30_000;
export const VIDEO_INSTANT_MAX_DURATION_SEC = 30;
export const VIDEO_INSTANT_VIDEO_QUALITY = '720p' as const;

/** Media instant P2P delivery state stored on media_items (schema v4). */
export const MEDIA_SYNC_STATES = [
  'local_only',
  'queued',
  'sending',
  'delivered',
  'failed',
] as const;
export type MediaSyncState = (typeof MEDIA_SYNC_STATES)[number];

export type ClipAbortReason = 'APP_BACKGROUNDED' | 'USER_DELETED' | 'CHANNEL_CLOSING';
export type ManifestAbortReason =
  | 'INVALID_SEQUENCE'
  | 'DIGEST_MISMATCH'
  | 'SCHEMA_ERROR'
  | 'DISCONNECTED'
  | 'APP_BACKGROUNDED';

export type NackReason =
  | 'CHECKSUM_MISMATCH'
  | 'SIZE_MISMATCH'
  | 'SIZE_EXCEEDED'
  | 'WRITE_ERROR'
  | 'STORAGE_FULL'
  | 'ID_CONFLICT'
  | 'UNEXPECTED_CHUNK'
  | 'INVALID_FRAME'
  | 'PAIRING_UNVERIFIED';

/** Local SQLite `clips` row (spec §3.2 + RECONSTRUCTED tail columns). */
export interface ClipRow {
  id: string;
  direction: ClipDirection;
  audio_state: AudioState;
  local_uri: string | null;
  file_size_bytes: number;
  duration_ms: number;
  checksum_sha256: string;
  context_tag: string;
  memory_note: string | null;
  transfer_state: TransferState;
  attempt_count: number;
  next_retry_at: number | null;
  last_error: string | null;
  created_at: number;
  delivered_at: number | null;
  received_at: number | null;
  is_favorite: 0 | 1;
  played_count: number;
  last_played_at: number | null;
  // Phase 2 (schema v2) keepsake metadata.
  mood_tag: MoodTag;
  time_of_day_tag: TimeOfDayTag;
  is_clip_locked: 0 | 1;
}

export interface PendingRegistration {
  roomId: string;
  sharedSecret: string;
  deviceToken: string;
  deviceId: string;
  registerOpId: string;
  invite: string;
  inviteHash: string;
  pairingVersion: number;
  createdAt: number;
  state: RegistrationOpState;
}

export interface PendingPairing {
  roomId: string;
  sharedSecret: string;
  deviceToken: string;
  deviceId: string;
  claimOpId: string;
  invite: string;
  inviterName: string;
  pairingVersion: number;
  createdAt: number;
  state: 'prepared' | 'claiming' | 'claimed_local_commit_pending';
}

export interface PendingRelink {
  oldRoomId: string;
  oldDeviceId: string;
  oldDeviceToken: string;
  oldRevokeOpId: string;
  oldRevoked: boolean;
  newRoomId: string;
  newRegisterOpId: string;
  newRegistered: boolean;
  newSharedSecret: string;
  newDeviceToken: string;
  newInvite: string;
  newInviteHash: string;
  targetPairingVersion: number;
  createdAt: number;
}

/**
 * Shared recording metadata (spec §8.1) — NEVER carries authoritative remote
 * local audio_state. Tail fields completed from §8.1 (PDF truncates after
 * fileSizeBytes).
 */
export interface SharedClipMetadata {
  id: string; // UUIDv4
  originDirection: OriginDirection;
  createdAt: number; // Unix ms
  durationMs: number; // 500..8500
  fileSizeBytes: number; // 1..262144
  checksumSha256: string;
  contextTag: string;
  memoryNote: string | null;
  deliveredAt: number | null;
  receivedAt: number | null;
  peerHasPlayableAudio: boolean;
}

// ---------- DataChannel control frames (JSON, label "arsh-sync-v1") ----------

export interface ProfileSyncFrame {
  type: 'PROFILE_SYNC';
  v: typeof WIRE_PROTOCOL_VERSION;
  deviceId: string;
  displayName: string;
  pairingVersion: number;
  verificationState: PairingVerificationState;
  manifestGen: number;
  pushToken: string | null;
}

export interface SafetyConfirmFrame {
  type: 'SAFETY_CONFIRM';
  v: typeof WIRE_PROTOCOL_VERSION;
  pairingVersion: number;
  status: 'confirmed' | 'mismatch';
  proofMac: string | null;
}

export interface NackFrame {
  type: 'NACK';
  v: typeof WIRE_PROTOCOL_VERSION;
  id: string | null;
  reason: NackReason;
}

export interface ClipMetaFrame {
  type: 'CLIP_META';
  v: typeof WIRE_PROTOCOL_VERSION;
  id: string;
  originDirection: OriginDirection;
  isResync: boolean;
  createdAt: number;
  durationMs: number;
  fileSizeBytes: number;
  checksumSha256: string;
  contextTag: string;
  memoryNote: string | null;
  /**
   * Phase 3.1 discriminator. Omitted/'audio' = legacy V1 voice clip; an old
   * peer simply rejects unknown photo frames instead of misreading them.
   */
  item_kind?: 'audio' | 'photo_instant' | 'video_instant';
  /** Only present for photo_instant/video_instant frames. */
  moodTag?: MoodTag;
  /** Only present for video_instant frames; true when recorded without audio. */
  isMuted?: boolean;
}

export interface ClipEndFrame {
  type: 'CLIP_END';
  v: typeof WIRE_PROTOCOL_VERSION;
  id: string;
  totalBytes: number;
  checksumSha256: string;
}

export interface AckFrame {
  type: 'ACK';
  v: typeof WIRE_PROTOCOL_VERSION;
  id: string;
  receivedAt: number;
}

export interface ClipAbortFrame {
  type: 'CLIP_ABORT';
  v: typeof WIRE_PROTOCOL_VERSION;
  id: string;
  reason: ClipAbortReason;
}

/**
 * Delete-for-both tombstones over arsh-sync-v1. Kisses reuse the existing
 * deleted_clip_ids ledger; Moments use deleted_media_ids. Both frames are
 * idempotent and acknowledged by the receiver after local deletion.
 */
export interface DeleteClipFrame {
  type: 'DELETE_CLIP';
  v: typeof WIRE_PROTOCOL_VERSION;
  id: string;
  deletedAt: number;
}

export interface DeleteMomentFrame {
  type: 'DELETE_MOMENT';
  v: typeof WIRE_PROTOCOL_VERSION;
  id: string;
  deletedAt: number;
}

export interface ManifestBeginFrame {
  type: 'MANIFEST_BEGIN';
  v: typeof WIRE_PROTOCOL_VERSION;
  snapshotId: string;
  manifestGen: number;
  totalPages: number;
  totalClipCount: number;
  digestSha256: string;
}

export interface ManifestPageFrame {
  type: 'MANIFEST_PAGE';
  v: typeof WIRE_PROTOCOL_VERSION;
  snapshotId: string;
  pageIndex: number;
  entries: SharedClipMetadata[];
}

export interface ManifestEndFrame {
  type: 'MANIFEST_END';
  v: typeof WIRE_PROTOCOL_VERSION;
  snapshotId: string;
  totalPages: number;
  totalClipCount: number;
  digestSha256: string;
}

export interface ManifestWantFrame {
  type: 'MANIFEST_WANT';
  v: typeof WIRE_PROTOCOL_VERSION;
  snapshotId: string;
  requestedIds: string[];
  maxRequestSize: typeof MAX_MANIFEST_WANT_IDS;
  audioRequired: true;
  reason: 'missing_local' | 'corrupt_repair';
  snapshotComplete: boolean;
}

export interface ManifestAbortFrame {
  type: 'MANIFEST_ABORT';
  v: typeof WIRE_PROTOCOL_VERSION;
  snapshotId: string;
  reason: ManifestAbortReason;
}

/** Frames allowed before pairing_verification_state === 'verified' (spec §6). */
export const PRE_VERIFICATION_ALLOWED_TYPES = ['PROFILE_SYNC', 'SAFETY_CONFIRM'] as const;

export type PreVerificationFrame = ProfileSyncFrame | SafetyConfirmFrame;
export type ControlFrame =
  | ProfileSyncFrame
  | SafetyConfirmFrame
  | ClipMetaFrame
  | ClipEndFrame
  | AckFrame
  | NackFrame
  | ClipAbortFrame
  | DeleteClipFrame
  | DeleteMomentFrame
  | ManifestBeginFrame
  | ManifestPageFrame
  | ManifestEndFrame
  | ManifestWantFrame
  | ManifestAbortFrame;

/** Minimal interface implemented by RTCDataChannel and Jest mocks alike. */
export interface SyncDataChannel {
  readonly readyState: 'connecting' | 'open' | 'closing' | 'closed';
  bufferedAmount: number;
  bufferedAmountLowThreshold: number;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(): void;
  addEventListener(type: 'bufferedamountlow' | 'close' | 'error', cb: () => void): void;
  removeEventListener(type: 'bufferedamountlow' | 'close' | 'error', cb: () => void): void;
}
