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

export type ClipDirection = 'sent' | 'received';
export type OriginDirection = 'sent_by_sender' | 'originally_from_peer';
export type AudioState = 'present' | 'reclaimed' | 'missing';
export type TransferState = 'queued' | 'sending' | 'delivered' | 'failed' | 'received';
export type PairingVerificationState = 'unverified' | 'local_confirmed' | 'verified' | 'mismatch';
export type RegistrationOpState = 'prepared' | 'registering' | 'registered_local_commit_pending';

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

// Phase 2 frame shapes (declared now so the protocol stays in one place).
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
  reason: 'APP_BACKGROUNDED' | 'USER_DELETED';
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
  totalClipCount: number;
  digestSha256: string;
}

export interface ManifestWantFrame {
  type: 'MANIFEST_WANT';
  v: typeof WIRE_PROTOCOL_VERSION;
  snapshotId: string;
  requestedIds: string[];
  maxRequestSize: 500;
  audioRequired: true;
  reason: 'missing_audio' | 'new_metadata' | 'repair';
  snapshotComplete: boolean;
}

export interface ManifestAbortFrame {
  type: 'MANIFEST_ABORT';
  v: typeof WIRE_PROTOCOL_VERSION;
  snapshotId: string;
  reason: 'INCOMPLETE' | 'DIGEST_MISMATCH' | 'INVALID_PAGE';
}

/** Frames allowed before pairing_verification_state === 'verified' (spec §6). */
export const PRE_VERIFICATION_ALLOWED_TYPES = ['PROFILE_SYNC', 'SAFETY_CONFIRM'] as const;

export type PreVerificationFrame = ProfileSyncFrame | SafetyConfirmFrame;
export type ControlFrame =
  | ProfileSyncFrame
  | SafetyConfirmFrame
  | NackFrame
  | ClipMetaFrame
  | ClipEndFrame
  | AckFrame
  | ClipAbortFrame
  | ManifestBeginFrame
  | ManifestPageFrame
  | ManifestEndFrame
  | ManifestWantFrame
  | ManifestAbortFrame;
