// Section 7 audio transfer engine — single-flight per direction, RAM-buffered
// single-write receiver, ordered reliable DataChannel backpressure, retry
// backoff, validated duplicate guard and repair.
import {
  ACK_TIMEOUT_MS,
  DC_BUFFERED_LOW_THRESHOLD,
  DC_BUFFERED_PAUSE_THRESHOLD,
  FREE_SPACE_BUFFER_BYTES,
  MAX_AUDIO_CHUNK_BYTES,
  MAX_AUDIO_FILE_BYTES,
  MAX_PHOTO_INSTANT_BYTES,
  MAX_VIDEO_INSTANT_BYTES,
  MAX_SEND_ATTEMPTS,
  RETRY_BACKOFF_MS,
  WIRE_PROTOCOL_VERSION,
  type AckFrame,
  type ClipAbortFrame,
  type ClipEndFrame,
  type ClipMetaFrame,
  type ClipRow,
  type ControlFrame,
  type DeleteClipFrame,
  type DeleteMomentFrame,
  type NackFrame,
  type NackReason,
  type OriginDirection,
  type PairingVerificationState,
  type SyncDataChannel,
  VIDEO_INSTANT_MAX_MS,
  VIDEO_INSTANT_MIN_MS,
} from '../types/models';
import type {
  ArshDbApi,
  CommitReceivedMediaInstantInput,
  CommitReceivedPhotoInstantInput,
  MediaItemRow,
} from '../storage/db';
import type { FileStore } from '../storage/fs';
import {
  isMoodTag,
  isTimeOfDayTag,
  normalizeMoodTag,
  normalizeTimeOfDayTag,
} from '../utils/keepsakeMeta';
import { parseMediaFileName, sniffMediaExtension } from '../utils/media';
import { sha256Hex, randomUuidV4 } from '../utils/crypto';
import {
  decodeBinaryAudioFrame,
  encodeBinaryAudioFrame,
  isMediaInstantMeta,
  isPhotoInstantMeta,
  isSafeUuidV4,
  isVideoInstantMeta,
  isValidAck,
  isValidClipEnd,
  isValidClipMeta,
  isValidDeleteClip,
  isValidDeleteMoment,
  serializeControlFrame,
} from '../utils/protocol';

export interface TransferDb {
  getVerificationState(): Promise<PairingVerificationState>;
  getNextQueuedLiveClip(now: number): Promise<ClipRow | null>;
  getClipById(id: string): Promise<ClipRow | null>;
  isTombstoned(id: string): Promise<boolean>;
  getClipTombstones(): Promise<Array<{ id: string; deleted_at: number }>>;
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
  /** Single SQLite tx: upsert received/repaired clip (preserving is_favorite/played_count) + bump manifest_gen. */
  commitReceivedClip(input: {
    meta: ClipMetaFrame;
    expectedLocalDirection: 'sent' | 'received';
    localUri: string;
    receivedAt: number;
  }): Promise<boolean>;
  /** Single SQLite tx: delete row + insert tombstone + bump manifest_gen & tombstone_gen. */
  deleteClipLocally(id: string, now: number): Promise<void>;
  // Phase 3.1 photo instants (media_items; never touch manifest_gen).
  getNextQueuedPhotoInstant(now: number): Promise<MediaItemRow | null>;
  getMediaItemById(id: string): Promise<MediaItemRow | null>;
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
  commitReceivedPhotoInstant(input: CommitReceivedPhotoInstantInput): Promise<boolean>;
  commitReceivedMediaInstant(input: CommitReceivedMediaInstantInput): Promise<boolean>;
  isMediaTombstoned(id: string): Promise<boolean>;
  getMediaTombstones(): Promise<Array<{ id: string; deleted_at: number }>>;
  deleteMediaItemWithTombstone(
    id: string,
    now: number,
    fs: FileStore
  ): Promise<boolean>;
}

export function createTransferDb(api: ArshDbApi): TransferDb {
  return {
    getVerificationState: () => api.getVerificationState(),
    getNextQueuedLiveClip: (now) => api.getNextQueuedLiveClip(now),
    getClipById: (id) => api.getClipById(id),
    isTombstoned: (id) => api.isTombstoned(id),
    getClipTombstones: () => api.getClipTombstones(),
    markSending: (id) => api.markSending(id),
    markMissingFile: (id) => api.markMissingFile(id),
    markDeliveredIfSent: (id, receivedAt) => api.markDeliveredIfSent(id, receivedAt),
    scheduleRetryOrFail: (id, reason, retryable, fixedBackoffMs, now) =>
      api.scheduleRetryOrFail(id, reason, retryable, fixedBackoffMs, now),
    resetSendingToQueued: () => api.resetSendingToQueued(),
    markClipAudioMissing: (id) => api.markClipAudioMissing(id),
    commitReceivedClip: (input) => api.commitReceivedClip(input),
    deleteClipLocally: (id, now) => api.deleteClipLocally(id, now),
    getNextQueuedPhotoInstant: (now) => api.getNextQueuedPhotoInstant(now),
    getMediaItemById: (id) => api.getMediaItemById(id),
    markMediaSending: (id) => api.markMediaSending(id),
    markMediaDeliveredIfSent: (id, sentAt) => api.markMediaDeliveredIfSent(id, sentAt),
    scheduleMediaRetryOrFail: (id, reason, retryable, fixedBackoffMs, now) =>
      api.scheduleMediaRetryOrFail(id, reason, retryable, fixedBackoffMs, now),
    resetMediaSendingToQueued: () => api.resetMediaSendingToQueued(),
    commitReceivedPhotoInstant: (input) => api.commitReceivedPhotoInstant(input),
    commitReceivedMediaInstant: (input) => api.commitReceivedMediaInstant(input),
    isMediaTombstoned: (id) => api.isMediaTombstoned(id),
    getMediaTombstones: () => api.getMediaTombstones(),
    deleteMediaItemWithTombstone: (id, now, fs) =>
      api.deleteMediaItemWithTombstone(id, now, fs),
  };
}

interface OutboundJob {
  clipId: string;
  isResync: boolean;
  kind: 'audio' | 'photo' | 'video';
}

interface InboundSession {
  kind: 'audio' | 'photo' | 'video';
  meta: ClipMetaFrame;
  expectedLocalDirection: 'sent' | 'received';
  buffer: Uint8Array;
  receivedBytes: number;
  tempFileName: string | null;
  activeWritePromise: Promise<void> | null;
  aborted: boolean;
}

type AckOutcome =
  | { kind: 'ack'; receivedAt: number }
  | { kind: 'nack'; reason: NackReason }
  | { kind: 'timeout' }
  | { kind: 'aborted' };

interface PendingAckWaiter {
  clipId: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (outcome: AckOutcome) => void;
}

export const RETRYABLE_NACKS: ReadonlySet<NackReason> = new Set<NackReason>([
  'CHECKSUM_MISMATCH',
  'SIZE_MISMATCH',
  'WRITE_ERROR',
  'UNEXPECTED_CHUNK',
]);

const VALID_NACK_REASONS: ReadonlySet<string> = new Set<NackReason>([
  'CHECKSUM_MISMATCH',
  'SIZE_MISMATCH',
  'SIZE_EXCEEDED',
  'WRITE_ERROR',
  'STORAGE_FULL',
  'ID_CONFLICT',
  'UNEXPECTED_CHUNK',
  'INVALID_FRAME',
  'PAIRING_UNVERIFIED',
]);

/** Backoff 5s -> 15s -> 45s -> 120s; null means failed (5th attempt exhausted). */
export function computeNextRetryMs(
  attemptCountAfterIncrement: number,
  fixedBackoffMs?: number,
  now = Date.now()
): number | null {
  if (fixedBackoffMs !== undefined) return now + fixedBackoffMs;
  if (attemptCountAfterIncrement >= MAX_SEND_ATTEMPTS) return null;
  const idx = Math.min(Math.max(attemptCountAfterIncrement - 1, 0), RETRY_BACKOFF_MS.length - 1);
  return now + RETRY_BACKOFF_MS[idx];
}

export interface TransferCallbacks {
  onStorageFullAlert?: () => void;
  onCloseChannel?: (reason: string) => void;
  onClipCommitted?: (id: string, direction?: 'sent' | 'received') => void;
  /** Photo instant delivered to partner (sender side). */
  onPhotoDelivered?: (id: string) => void;
  /** Photo instant permanently committed into local vault (receiver side). */
  onPhotoReceived?: (id: string) => void;
  /** Delete-for-both frame applied from partner. */
  onClipDeleted?: (id: string) => void;
  onMediaDeleted?: (id: string) => void;
  onControlSent?: (frame: ControlFrame) => void;
  now?: () => number;
  /** Test hook — production always uses ACK_TIMEOUT_MS (10s). */
  ackTimeoutMs?: number;
}

export class TransferEngine {
  private dc: SyncDataChannel | null = null;
  private syncAllowed = false;

  // Single-flight mutex flags — one per direction, never overlap.
  private outboundBusy = false;
  private inboundBusy = false;
  private outboundAbort: AbortController | null = null;
  private activeOutboundClipId: string | null = null;
  private activeInbound: InboundSession | null = null;
  private resyncQueue: OutboundJob[] = [];
  private ackWaiter: PendingAckWaiter | null = null;
  private repeatedInvalidFrames = 0;

  // Inbound message serialization: ordered channel + async CLIP_META handling
  // must never let a chunk overtake its CLIP_META.
  private inboundQueue: Promise<void> = Promise.resolve();

  // Cooperative teardown state inspected by lifecycle.ts (Test W).
  public tmpCleanupPending = false;
  private pendingStallFile: string | null = null;
  private lastWritePromise: Promise<void> | null = null;
  /** Tombstone frames already emitted on the current DataChannel session. */
  private sentTombstones = new Set<string>();

  constructor(
    private readonly db: TransferDb,
    private readonly fs: FileStore,
    private readonly callbacks: TransferCallbacks = {}
  ) {}

  private now(): number {
    return this.callbacks.now ? this.callbacks.now() : Date.now();
  }

  private ackTimeoutMs(): number {
    return this.callbacks.ackTimeoutMs ?? ACK_TIMEOUT_MS;
  }

  attachChannel(dc: SyncDataChannel): void {
    this.dc = dc;
    dc.bufferedAmountLowThreshold = DC_BUFFERED_LOW_THRESHOLD;
    this.repeatedInvalidFrames = 0;
    this.sentTombstones = new Set();
  }

  detachChannel(): void {
    this.syncAllowed = false;
    this.outboundAbort?.abort();
    this.resolveAckWaiter({ kind: 'aborted' });
    this.dc = null;
    this.sentTombstones = new Set();
  }

  setSyncAllowed(allowed: boolean): void {
    this.syncAllowed = allowed;
    if (allowed) {
      void this.pumpOutbound();
    } else {
      this.outboundAbort?.abort();
      this.resolveAckWaiter({ kind: 'aborted' });
    }
  }

  isSyncAllowed(): boolean {
    return this.syncAllowed;
  }

  isOutboundBusy(): boolean {
    return this.outboundBusy;
  }

  isInboundBusy(): boolean {
    return this.inboundBusy;
  }

  enqueueResyncIds(ids: string[]): void {
    for (const id of ids) {
      if (isSafeUuidV4(id) && !this.resyncQueue.some((j) => j.clipId === id)) {
        this.resyncQueue.push({ clipId: id, isResync: true, kind: 'audio' });
      }
    }
    void this.pumpOutbound();
  }

  getActiveInboundWritePromise(): Promise<void> | null {
    return this.activeInbound?.activeWritePromise ?? this.lastWritePromise;
  }

  getActiveInboundTempFile(): string | null {
    return this.activeInbound?.tempFileName ?? this.pendingStallFile;
  }

  getActiveOutboundClipId(): string | null {
    return this.activeOutboundClipId;
  }

  emitBestEffortAbort(clipId: string, reason: ClipAbortFrame['reason']): void {
    if (!this.dc || this.dc.readyState !== 'open') return;
    try {
      this.sendJson({
        type: 'CLIP_ABORT',
        v: WIRE_PROTOCOL_VERSION,
        id: clipId,
        reason,
      } satisfies ClipAbortFrame);
    } catch {
      // Best-effort only — never block teardown on a closing socket.
    }
  }

  /**
   * Unified delete-for-both for a Kiss. Aborts any active transfer, deletes
   * the local file/row, records the existing deleted_clip_ids tombstone, and
   * emits DELETE_CLIP immediately when connected. If offline, the persisted
   * tombstone is flushed automatically on the next verified connection.
   */
  async deleteClipLocally(rawId: string): Promise<void> {
    const id = String(rawId).toLowerCase();
    if (!isSafeUuidV4(id)) return;
    if (this.activeOutboundClipId === id && this.outboundAbort) {
      this.emitBestEffortAbort(id, 'USER_DELETED');
      this.outboundAbort.abort();
      this.resolveAckWaiter({ kind: 'aborted' });
    }
    this.resyncQueue = this.resyncQueue.filter((j) => j.clipId !== id);
    if (this.activeInbound?.meta.id === id) {
      this.abortInboundSession();
    }
    await this.fs.deleteIfExists('vault', `${id}.m4a`);
    const deletedAt = this.now();
    await this.db.deleteClipLocally(id, deletedAt);
    this.emitDeleteClipIfConnected(id, deletedAt);
  }

  /** Alias used by callers that think in terms of the unified Delete action. */
  async deleteClipForBoth(id: string): Promise<void> {
    await this.deleteClipLocally(id);
  }

  /**
   * Unified delete-for-both for a Moment: abort active delivery, unlink the
   * local file under arsh/kisses, remove the media_items row, record the
   * deleted_media_ids tombstone, and send/queue DELETE_MOMENT.
   */
  async deleteMediaItem(rawId: string): Promise<boolean> {
    const id = String(rawId).toLowerCase();
    if (!isSafeUuidV4(id)) return false;
    if (this.activeOutboundClipId === id && this.outboundAbort) {
      this.emitBestEffortAbort(id, 'USER_DELETED');
      this.outboundAbort.abort();
      this.resolveAckWaiter({ kind: 'aborted' });
    }
    if (this.activeInbound?.meta.id === id) {
      this.abortInboundSession();
    }
    const deletedAt = this.now();
    const deleted = await this.db.deleteMediaItemWithTombstone(id, deletedAt, this.fs);
    this.emitDeleteMomentIfConnected(id, deletedAt);
    return deleted;
  }

  async deleteMediaItemForBoth(id: string): Promise<boolean> {
    return this.deleteMediaItem(id);
  }

  private emitDeleteClipIfConnected(id: string, deletedAt: number): void {
    const key = `c:${id}`;
    if (
      !this.syncAllowed ||
      !this.dc ||
      this.dc.readyState !== 'open' ||
      this.sentTombstones.has(key)
    ) {
      return;
    }
    try {
      this.sendJson({
        type: 'DELETE_CLIP',
        v: WIRE_PROTOCOL_VERSION,
        id,
        deletedAt,
      } satisfies DeleteClipFrame);
      this.sentTombstones.add(key);
    } catch {
      // Reconnect flush will retry from the persisted tombstone ledger.
    }
  }

  private emitDeleteMomentIfConnected(id: string, deletedAt: number): void {
    const key = `m:${id}`;
    if (
      !this.syncAllowed ||
      !this.dc ||
      this.dc.readyState !== 'open' ||
      this.sentTombstones.has(key)
    ) {
      return;
    }
    try {
      this.sendJson({
        type: 'DELETE_MOMENT',
        v: WIRE_PROTOCOL_VERSION,
        id,
        deletedAt,
      } satisfies DeleteMomentFrame);
      this.sentTombstones.add(key);
    } catch {
      // Reconnect flush will retry from the persisted tombstone ledger.
    }
  }

  private async flushDeleteTombstones(): Promise<void> {
    if (!this.syncAllowed || !this.dc || this.dc.readyState !== 'open') return;
    const [clipTombstones, mediaTombstones] = await Promise.all([
      this.db.getClipTombstones(),
      this.db.getMediaTombstones(),
    ]);
    for (const tomb of clipTombstones) {
      this.emitDeleteClipIfConnected(tomb.id.toLowerCase(), tomb.deleted_at);
    }
    for (const tomb of mediaTombstones) {
      this.emitDeleteMomentIfConnected(tomb.id.toLowerCase(), tomb.deleted_at);
    }
  }

  /** Vault delete for a photo instant: abort active outbound delivery if any. */
  cancelPhotoOutbound(id: string): void {
    if (this.activeOutboundClipId === id && this.outboundAbort) {
      this.emitBestEffortAbort(id, 'USER_DELETED');
      this.outboundAbort.abort();
      this.resolveAckWaiter({ kind: 'aborted' });
    }
  }

  /** Cooperative teardown helper called by lifecycle.ts when a write outlives 1.5s. */
  markStalledCleanupPending(tempFileName: string, writePromise: Promise<void>): void {
    this.tmpCleanupPending = true;
    this.pendingStallFile = tempFileName;
    this.lastWritePromise = writePromise;
    const cleanup = async () => {
      try {
        // Delete ONLY this specific <id>-<nonce>.part file.
        await this.fs.deleteIfExists('tmp/transfers', tempFileName);
      } finally {
        this.tmpCleanupPending = false;
        this.pendingStallFile = null;
        this.lastWritePromise = null;
        this.activeInbound = null;
        this.inboundBusy = false;
      }
    };
    // Handle both resolution and rejection; never leave an unhandled rejection.
    void writePromise.then(cleanup, cleanup);
  }

  clearIdleInboundState(): void {
    this.activeInbound = null;
    this.inboundBusy = false;
    this.tmpCleanupPending = false;
    this.pendingStallFile = null;
    this.lastWritePromise = null;
  }

  // -------------------- OUTBOUND SENDER (Steps 1–5, 9–11, 16) --------------------

  async pumpOutbound(): Promise<void> {
    if (this.outboundBusy || !this.syncAllowed || !this.dc || this.dc.readyState !== 'open') return;

    this.outboundBusy = true;
    const abort = new AbortController();
    this.outboundAbort = abort;
    let ranJob = false;
    let shouldContinue = true;

    try {
      if ((await this.db.getVerificationState()) !== 'verified') return;
      await this.flushDeleteTombstones();
      const liveRow = await this.db.getNextQueuedLiveClip(this.now());
      const photoRow = liveRow ? null : await this.db.getNextQueuedPhotoInstant(this.now());
      const job: OutboundJob | null = liveRow
        ? { clipId: liveRow.id, isResync: false, kind: 'audio' }
        : photoRow
          ? {
              clipId: photoRow.id,
              isResync: false,
              kind: photoRow.media_type === 'video' ? 'video' : 'photo',
            }
          : this.resyncQueue.shift() ?? null;
      if (!job) return;
      ranJob = true;
      this.activeOutboundClipId = job.clipId;
      shouldContinue =
        job.kind === 'photo' || job.kind === 'video'
          ? await this.runSingleMediaOutbound(job, abort.signal)
          : await this.runSingleOutbound(job, abort.signal);
    } catch (err) {
      shouldContinue = false;
      console.warn('[arsh] outbound send failed', err instanceof Error ? err.message : 'unknown');
    } finally {
      this.outboundAbort = null;
      this.activeOutboundClipId = null;
      this.outboundBusy = false;
      if (ranJob && shouldContinue && this.syncAllowed && this.dc?.readyState === 'open') {
        void this.pumpOutbound();
      }
    }
  }

  private async runSingleOutbound(job: OutboundJob, signal: AbortSignal): Promise<boolean> {
    const row = await this.db.getClipById(job.clipId);
    if (!row) return true;

    // Step 2: mark 'sending' strictly for live outbound sends — never a received resync row.
    if (!job.isResync && row.direction === 'sent') {
      await this.db.markSending(row.id);
    }

    if (row.audio_state !== 'present' || !row.local_uri) {
      return true;
    }

    // Step 3: verify disk existence & size bounds.
    const fileName = `${row.id}.m4a`;
    const stat = await this.fs.stat('vault', fileName);
    const invalidLocalFile = !stat || stat.sizeBytes < 1 || stat.sizeBytes > MAX_AUDIO_FILE_BYTES;
    // Step 4: verify stored SHA-256 against disk bytes before sending.
    const actualHash = invalidLocalFile ? null : await this.fs.sha256Hex('vault', fileName);
    if (invalidLocalFile || actualHash !== row.checksum_sha256) {
      if (job.isResync && row.direction !== 'sent') {
        await this.db.markClipAudioMissing(row.id);
      } else {
        await this.db.markMissingFile(row.id);
      }
      return true;
    }

    const originDirection: OriginDirection =
      row.direction === 'sent' ? 'sent_by_sender' : 'originally_from_peer';

    const meta: ClipMetaFrame = {
      type: 'CLIP_META',
      v: WIRE_PROTOCOL_VERSION,
      id: row.id,
      originDirection,
      isResync: job.isResync,
      createdAt: row.created_at,
      durationMs: row.duration_ms,
      fileSizeBytes: stat!.sizeBytes,
      checksumSha256: row.checksum_sha256,
      contextTag: row.context_tag,
      memoryNote: row.memory_note,
    };

    const bytes = await this.fs.readBytes('vault', fileName);
    if (signal.aborted || !this.dc || this.dc.readyState !== 'open') {
      if (!job.isResync && row.direction === 'sent') {
        await this.db.resetSendingToQueued();
      }
      return false;
    }

    // Step 5: transmit CLIP_META and arm 10s response/ACK guard.
    const ackPromise = this.waitForAckOrNack(row.id, this.ackTimeoutMs());
    try {
      this.sendJson(meta);

      // Steps 9 & 10: stream <= 16 KB binary frames with cooperative backpressure.
      let offset = 0;
      while (offset < bytes.byteLength) {
        if (signal.aborted || !this.dc || this.dc.readyState !== 'open') {
          this.resolveAckWaiter({ kind: 'aborted' });
          break;
        }
        if (this.ackWaiter === null) {
          // Early ACK (duplicate/tombstone/reclaimed) or early NACK already arrived.
          break;
        }
        if (this.dc.bufferedAmount > DC_BUFFERED_PAUSE_THRESHOLD) {
          const drained = await this.waitForBackpressure(this.dc, signal);
          if (!drained) {
            this.resolveAckWaiter({ kind: 'aborted' });
            break;
          }
          if (signal.aborted || this.ackWaiter === null) continue;
        }
        const end = Math.min(offset + MAX_AUDIO_CHUNK_BYTES, bytes.byteLength);
        const frame = encodeBinaryAudioFrame(row.id, bytes.subarray(offset, end));
        this.dc.send(frame);
        offset = end;
      }

      // Step 11: send CLIP_END only if still awaiting final ACK.
      if (this.ackWaiter && this.dc && this.dc.readyState === 'open' && !signal.aborted) {
        const endFrame: ClipEndFrame = {
          type: 'CLIP_END',
          v: WIRE_PROTOCOL_VERSION,
          id: row.id,
          totalBytes: bytes.byteLength,
          checksumSha256: row.checksum_sha256,
        };
        this.resetAckTimer(row.id, this.ackTimeoutMs());
        this.sendJson(endFrame);
      }
    } catch {
      this.resolveAckWaiter({ kind: 'aborted' });
      if (!job.isResync && row.direction === 'sent') {
        await this.db.resetSendingToQueued();
      }
      return false;
    }

    // Step 16: handle terminal ACK / NACK / timeout.
    const outcome = await ackPromise;
    if (outcome.kind === 'ack') {
      if (row.direction === 'sent' && row.transfer_state !== 'delivered') {
        await this.db.markDeliveredIfSent(row.id, outcome.receivedAt);
      }
      // Sender ALWAYS retains its original local .m4a copy.
      return true;
    }

    if (outcome.kind === 'aborted') {
      if (!job.isResync && row.direction === 'sent') {
        await this.db.resetSendingToQueued();
      }
      return false;
    }
    if (job.isResync || row.direction !== 'sent') return true;

    if (outcome.kind === 'timeout') {
      await this.db.scheduleRetryOrFail(row.id, 'ACK_TIMEOUT', true, undefined, this.now());
      return true;
    }

    if (outcome.reason === 'STORAGE_FULL') {
      // Retryable pause: 120s backoff (does not count toward the 5-attempt cap).
      await this.db.scheduleRetryOrFail(row.id, outcome.reason, true, 120_000, this.now());
    } else if (RETRYABLE_NACKS.has(outcome.reason)) {
      await this.db.scheduleRetryOrFail(row.id, outcome.reason, true, undefined, this.now());
    } else {
      await this.db.scheduleRetryOrFail(row.id, outcome.reason, false, undefined, this.now());
      if (outcome.reason === 'INVALID_FRAME') {
        this.repeatedInvalidFrames += 1;
        if (this.repeatedInvalidFrames >= 3) {
          this.callbacks.onCloseChannel?.('REPEATED_INVALID_FRAME');
          return false;
        }
      }
    }
    return true;
  }

  // -------------------- MEDIA MOMENT OUTBOUND (Phase 3.1) --------------------

  private async runSingleMediaOutbound(job: OutboundJob, signal: AbortSignal): Promise<boolean> {
    const row = await this.db.getMediaItemById(job.clipId);
    if (!row) return true;
    if (row.direction !== 'sent') return true;
    const isVideo = row.media_type === 'video';
    const isPhoto = row.media_type === 'photo';
    if (!isVideo && !isPhoto) return true;

    await this.db.markMediaSending(row.id);

    const maxBytes = isVideo ? MAX_VIDEO_INSTANT_BYTES : MAX_PHOTO_INSTANT_BYTES;
    const expectedExt = isVideo ? 'mp4' : 'jpg';
    const durationValid = isVideo
      ? Number.isInteger(row.duration_ms) &&
        row.duration_ms >= VIDEO_INSTANT_MIN_MS &&
        row.duration_ms <= VIDEO_INSTANT_MAX_MS
      : row.duration_ms === 0;
    const parsed = parseMediaFileName(row.file_name, row.id);
    const validRecord =
      parsed !== null &&
      parsed.extension === expectedExt &&
      durationValid &&
      row.file_size_bytes >= 1 &&
      row.file_size_bytes <= maxBytes;
    if (!validRecord) {
      await this.db.scheduleMediaRetryOrFail(row.id, 'FILE_INVALID', false, undefined, this.now());
      return true;
    }

    const stat = await this.fs.stat('kisses', row.file_name);
    const invalidLocalFile = !stat || stat.sizeBytes < 1 || stat.sizeBytes > maxBytes;
    const actualHash = invalidLocalFile
      ? null
      : await this.fs.sha256Hex('kisses', row.file_name);
    if (
      invalidLocalFile ||
      actualHash !== row.checksum_sha256 ||
      stat!.sizeBytes !== row.file_size_bytes
    ) {
      await this.db.scheduleMediaRetryOrFail(
        row.id,
        'FILE_MISSING',
        false,
        undefined,
        this.now()
      );
      return true;
    }

    const bytes = await this.fs.readBytes('kisses', row.file_name);
    if (
      bytes.byteLength !== row.file_size_bytes ||
      bytes.byteLength > maxBytes ||
      sniffMediaExtension(bytes) !== expectedExt
    ) {
      await this.db.scheduleMediaRetryOrFail(
        row.id,
        'FILE_INVALID',
        false,
        undefined,
        this.now()
      );
      return true;
    }

    const meta: ClipMetaFrame = {
      type: 'CLIP_META',
      v: WIRE_PROTOCOL_VERSION,
      id: row.id,
      item_kind: isVideo ? 'video_instant' : 'photo_instant',
      originDirection: 'sent_by_sender',
      isResync: false,
      createdAt: row.created_at_ms,
      durationMs: isVideo ? row.duration_ms : 0,
      fileSizeBytes: bytes.byteLength,
      checksumSha256: row.checksum_sha256,
      contextTag: row.time_of_day_tag,
      memoryNote: row.note ? row.note : null,
      moodTag: row.mood_tag,
      ...(isVideo ? { isMuted: row.is_muted === 1 } : {}),
    };

    if (signal.aborted || !this.dc || this.dc.readyState !== 'open') {
      await this.db.resetMediaSendingToQueued();
      return false;
    }

    const ackPromise = this.waitForAckOrNack(row.id, this.ackTimeoutMs());
    try {
      this.sendJson(meta);

      let offset = 0;
      while (offset < bytes.byteLength) {
        if (signal.aborted || !this.dc || this.dc.readyState !== 'open') {
          this.resolveAckWaiter({ kind: 'aborted' });
          break;
        }
        if (this.ackWaiter === null) break;
        if (this.dc.bufferedAmount > DC_BUFFERED_PAUSE_THRESHOLD) {
          const drained = await this.waitForBackpressure(this.dc, signal);
          if (!drained) {
            this.resolveAckWaiter({ kind: 'aborted' });
            break;
          }
          if (signal.aborted || this.ackWaiter === null) continue;
        }
        const end = Math.min(offset + MAX_AUDIO_CHUNK_BYTES, bytes.byteLength);
        this.dc.send(encodeBinaryAudioFrame(row.id, bytes.subarray(offset, end)));
        offset = end;
      }

      if (this.ackWaiter && this.dc && this.dc.readyState === 'open' && !signal.aborted) {
        const endFrame: ClipEndFrame = {
          type: 'CLIP_END',
          v: WIRE_PROTOCOL_VERSION,
          id: row.id,
          totalBytes: bytes.byteLength,
          checksumSha256: row.checksum_sha256,
        };
        this.resetAckTimer(row.id, this.ackTimeoutMs());
        this.sendJson(endFrame);
      }
    } catch {
      this.resolveAckWaiter({ kind: 'aborted' });
      await this.db.resetMediaSendingToQueued();
      return false;
    }

    const outcome = await ackPromise;
    if (outcome.kind === 'ack') {
      if (row.sync_state !== 'delivered') {
        await this.db.markMediaDeliveredIfSent(row.id, this.now());
      }
      this.callbacks.onPhotoDelivered?.(row.id);
      return true;
    }
    if (outcome.kind === 'aborted') {
      await this.db.resetMediaSendingToQueued();
      return false;
    }
    if (outcome.kind === 'timeout') {
      await this.db.scheduleMediaRetryOrFail(row.id, 'ACK_TIMEOUT', true, undefined, this.now());
      return true;
    }
    if (outcome.reason === 'STORAGE_FULL') {
      await this.db.scheduleMediaRetryOrFail(row.id, outcome.reason, true, 120_000, this.now());
    } else if (RETRYABLE_NACKS.has(outcome.reason)) {
      await this.db.scheduleMediaRetryOrFail(row.id, outcome.reason, true, undefined, this.now());
    } else {
      await this.db.scheduleMediaRetryOrFail(row.id, outcome.reason, false, undefined, this.now());
    }
    return true;
  }

  private waitForBackpressure(dc: SyncDataChannel, signal: AbortSignal): Promise<boolean> {
    if (dc.bufferedAmount <= DC_BUFFERED_LOW_THRESHOLD) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const cleanup = () => {
        dc.removeEventListener('bufferedamountlow', onLow);
        dc.removeEventListener('close', onAbort);
        dc.removeEventListener('error', onAbort);
        signal.removeEventListener('abort', onAbort);
      };
      const onLow = () => {
        cleanup();
        resolve(true);
      };
      const onAbort = () => {
        cleanup();
        resolve(false);
      };
      dc.addEventListener('bufferedamountlow', onLow);
      dc.addEventListener('close', onAbort);
      dc.addEventListener('error', onAbort);
      signal.addEventListener('abort', onAbort);
    });
  }

  private waitForAckOrNack(clipId: string, timeoutMs: number): Promise<AckOutcome> {
    this.resolveAckWaiter({ kind: 'aborted' });
    return new Promise<AckOutcome>((resolve) => {
      const timer = setTimeout(() => {
        if (this.ackWaiter?.clipId === clipId) {
          this.ackWaiter = null;
          resolve({ kind: 'timeout' });
        }
      }, timeoutMs);
      this.ackWaiter = { clipId, timer, resolve };
    });
  }

  private resetAckTimer(clipId: string, timeoutMs: number): void {
    if (!this.ackWaiter || this.ackWaiter.clipId !== clipId) return;
    clearTimeout(this.ackWaiter.timer);
    this.ackWaiter.timer = setTimeout(() => {
      if (this.ackWaiter?.clipId === clipId) {
        const w = this.ackWaiter;
        this.ackWaiter = null;
        w.resolve({ kind: 'timeout' });
      }
    }, timeoutMs);
  }

  private resolveAckWaiter(outcome: AckOutcome): void {
    if (!this.ackWaiter) return;
    const w = this.ackWaiter;
    this.ackWaiter = null;
    clearTimeout(w.timer);
    w.resolve(outcome);
  }

  // -------------------- INBOUND RECEIVER (RAM-Buffered Single-Write) --------------------

  /** All inbound frames are serialized so chunks can never overtake CLIP_META. */
  handleControlFrame(frame: ControlFrame | ClipMetaFrame | ClipEndFrame | AckFrame | NackFrame | ClipAbortFrame): Promise<void> {
    const task = this.inboundQueue.then(() => this.processControlFrame(frame));
    this.inboundQueue = task.catch(() => undefined);
    return task;
  }

  handleBinaryFrame(raw: Uint8Array): Promise<void> {
    const task = this.inboundQueue.then(() => this.processBinaryFrame(raw));
    this.inboundQueue = task.catch(() => undefined);
    return task;
  }

  /** Fast path when the transport already decoded the binary frame header. */
  handleDecodedBinaryFrame(clipId: string, payload: Uint8Array): Promise<void> {
    const task = this.inboundQueue.then(() => this.processDecodedChunk(clipId, payload));
    this.inboundQueue = task.catch(() => undefined);
    return task;
  }

  private async processControlFrame(frame: ControlFrame): Promise<void> {
    if (!frame || typeof frame !== 'object') return;
    switch (frame.type) {
      case 'ACK':
        if (isValidAck(frame) && this.ackWaiter?.clipId === frame.id) {
          this.resolveAckWaiter({ kind: 'ack', receivedAt: frame.receivedAt });
        }
        return;
      case 'NACK':
        if (
          this.ackWaiter &&
          (frame.id === null || this.ackWaiter.clipId === frame.id) &&
          typeof frame.reason === 'string' &&
          VALID_NACK_REASONS.has(frame.reason)
        ) {
          this.resolveAckWaiter({ kind: 'nack', reason: frame.reason });
        }
        return;
      case 'CLIP_ABORT':
        if (
          this.activeInbound?.meta.id === frame.id &&
          !this.activeInbound.activeWritePromise
        ) {
          this.abortInboundSession();
        }
        return;
      case 'DELETE_CLIP':
        if (!isValidDeleteClip(frame)) {
          const badId = (frame as { id?: unknown }).id;
          this.sendNack(isSafeUuidV4(badId) ? badId.toLowerCase() : null, 'INVALID_FRAME');
          return;
        }
        await this.onRemoteDeleteClip(frame);
        return;
      case 'DELETE_MOMENT':
        if (!isValidDeleteMoment(frame)) {
          const badId = (frame as { id?: unknown }).id;
          this.sendNack(isSafeUuidV4(badId) ? badId.toLowerCase() : null, 'INVALID_FRAME');
          return;
        }
        await this.onRemoteDeleteMoment(frame);
        return;
      case 'CLIP_META':
        await this.onClipMeta(frame);
        return;
      case 'CLIP_END':
        await this.onClipEnd(frame);
        return;
      default:
        // Manifest / profile frames are routed by the runtime, not the transfer engine.
        return;
    }
  }

  private async onClipMeta(meta: ClipMetaFrame): Promise<void> {
    const raw = meta as Partial<ClipMetaFrame> | null;
    if ((await this.db.getVerificationState()) !== 'verified') {
      const badId = (raw as { id?: unknown } | null)?.id;
      this.sendNack(isSafeUuidV4(badId) ? badId : null, 'PAIRING_UNVERIFIED');
      return;
    }
    if (!isValidClipMeta(raw ?? {})) {
      const badId = (raw as { id?: unknown } | null)?.id;
      this.sendNack(isSafeUuidV4(badId) ? badId : null, 'INVALID_FRAME');
      return;
    }
    const normalizedMeta: ClipMetaFrame = { ...meta, id: meta.id.toLowerCase() };
    if (this.inboundBusy) {
      this.sendNack(normalizedMeta.id, 'UNEXPECTED_CHUNK');
      return;
    }
    if (isMediaInstantMeta(normalizedMeta)) {
      await this.onMediaInstantMeta(normalizedMeta);
      return;
    }

    // Section 7.4: Strict 4-Step Validated Duplicate Guard (exact order!).

    // Step 1: Directional tombstone blocks resurrection — reply ACK immediately.
    if (await this.db.isTombstoned(normalizedMeta.id)) {
      this.sendAck(normalizedMeta.id, this.now());
      return;
    }

    // Step 2: Direction & checksum compatibility check.
    const expectedLocalDirection: 'sent' | 'received' =
      normalizedMeta.originDirection === 'originally_from_peer' ? 'sent' : 'received';
    const existing = await this.db.getClipById(normalizedMeta.id);
    if (existing) {
      if (
        existing.direction !== expectedLocalDirection ||
        existing.checksum_sha256 !== normalizedMeta.checksumSha256
      ) {
        this.sendNack(normalizedMeta.id, 'ID_CONFLICT');
        return;
      }
      // Step 3: Intentional reclaim is never re-downloaded.
      if (existing.audio_state === 'reclaimed') {
        this.sendAck(normalizedMeta.id, this.now());
        return;
      }
      // Step 4: Verify actual disk bytes before ACKing a 'present' row.
      if (existing.audio_state === 'present') {
        const fileName = `${normalizedMeta.id}.m4a`;
        const stat = await this.fs.stat('vault', fileName);
        if (stat && stat.sizeBytes === normalizedMeta.fileSizeBytes) {
          const diskHash = await this.fs.sha256Hex('vault', fileName);
          if (diskHash === normalizedMeta.checksumSha256) {
            this.sendAck(normalizedMeta.id, this.now());
            return;
          }
        }
        // Absent or corrupted — remove bad file, flip missing, fall through to repair.
        await this.fs.deleteIfExists('vault', fileName);
        await this.db.markClipAudioMissing(normalizedMeta.id);
      }
    }

    // Step 7: Free app-private storage >= fileSizeBytes + 10 MB buffer.
    const freeBytes = await this.fs.getFreeDiskBytes();
    if (freeBytes < normalizedMeta.fileSizeBytes + FREE_SPACE_BUFFER_BYTES) {
      this.callbacks.onStorageFullAlert?.();
      this.sendNack(normalizedMeta.id, 'STORAGE_FULL');
      return;
    }

    // Allocate one exact RAM buffer (<= 256 KB); zero .part churn until CLIP_END verifies.
    this.inboundBusy = true;
    this.activeInbound = {
      kind: 'audio',
      meta: normalizedMeta,
      expectedLocalDirection,
      buffer: new Uint8Array(normalizedMeta.fileSizeBytes),
      receivedBytes: 0,
      tempFileName: null,
      activeWritePromise: null,
      aborted: false,
    };
  }

  /**
   * Media moment inbound Meta guard (photos + videos). A duplicate id with the
   * same checksum is ACKed without re-downloading and never overwrites the
   * receiver's local note/favorite/lock edits.
   */
  private async onMediaInstantMeta(meta: ClipMetaFrame): Promise<void> {
    const isVideo = isVideoInstantMeta(meta);
    if (!isMoodTag(meta.moodTag) || !isTimeOfDayTag(meta.contextTag)) {
      this.sendNack(meta.id, 'INVALID_FRAME');
      return;
    }
    if (
      isVideo &&
      (!Number.isInteger(meta.durationMs) ||
        meta.durationMs < VIDEO_INSTANT_MIN_MS ||
        meta.durationMs > VIDEO_INSTANT_MAX_MS)
    ) {
      this.sendNack(meta.id, 'INVALID_FRAME');
      return;
    }
    // Delete-for-both tombstone wins over delayed/duplicate evening delivery:
    // ACK immediately so the sender stops, but never resurrect the Moment.
    if (await this.db.isMediaTombstoned(meta.id)) {
      this.sendAck(meta.id, this.now());
      return;
    }
    const existing = await this.db.getMediaItemById(meta.id);
    if (existing) {
      if (
        existing.direction !== 'received' ||
        existing.media_type !== (isVideo ? 'video' : 'photo') ||
        existing.checksum_sha256.toLowerCase() !== meta.checksumSha256.toLowerCase()
      ) {
        this.sendNack(meta.id, 'ID_CONFLICT');
        return;
      }
      this.sendAck(meta.id, existing.received_at ?? this.now());
      return;
    }
    const freeBytes = await this.fs.getFreeDiskBytes();
    if (freeBytes < meta.fileSizeBytes + FREE_SPACE_BUFFER_BYTES) {
      this.callbacks.onStorageFullAlert?.();
      this.sendNack(meta.id, 'STORAGE_FULL');
      return;
    }
    this.inboundBusy = true;
    this.activeInbound = {
      kind: isVideo ? 'video' : 'photo',
      meta,
      expectedLocalDirection: 'received',
      buffer: new Uint8Array(meta.fileSizeBytes),
      receivedBytes: 0,
      tempFileName: null,
      activeWritePromise: null,
      aborted: false,
    };
  }

  private processBinaryFrame(raw: Uint8Array): void {
    const decoded = decodeBinaryAudioFrame(raw);
    if (!decoded.ok) {
      this.abortInboundSession();
      this.sendNack(null, 'INVALID_FRAME');
      return;
    }
    this.processDecodedChunk(decoded.clipId, decoded.payload);
  }

  private processDecodedChunk(rawClipId: string, payload: Uint8Array): void {
    if (!isSafeUuidV4(rawClipId) || payload.byteLength < 1 || payload.byteLength > MAX_AUDIO_CHUNK_BYTES) {
      this.abortInboundSession();
      this.sendNack(null, 'INVALID_FRAME');
      return;
    }
    const clipId = rawClipId.toLowerCase();
    const session = this.activeInbound;
    if (!session || session.aborted || session.meta.id !== clipId) {
      if (session && !session.aborted) this.abortInboundSession();
      this.sendNack(clipId, 'UNEXPECTED_CHUNK');
      return;
    }
    const nextSize = session.receivedBytes + payload.byteLength;
    if (nextSize > session.meta.fileSizeBytes) {
      // Duplicate or extra chunk — abort immediately without touching disk.
      const id = session.meta.id;
      this.abortInboundSession();
      this.sendNack(id, 'SIZE_EXCEEDED');
      return;
    }
    session.buffer.set(payload, session.receivedBytes);
    session.receivedBytes = nextSize;
  }

  private async onClipEnd(endFrame: ClipEndFrame): Promise<void> {
    const session = this.activeInbound;
    const endId = typeof endFrame?.id === 'string' ? endFrame.id.toLowerCase() : null;
    if (!session || session.aborted || session.meta.id !== endId) {
      this.sendNack(isSafeUuidV4(endId) ? endId : null, 'UNEXPECTED_CHUNK');
      return;
    }
    if (!isValidClipEnd(endFrame)) {
      this.abortInboundSession();
      this.sendNack(session.meta.id, 'INVALID_FRAME');
      return;
    }
    const { meta, expectedLocalDirection, buffer, receivedBytes } = session;
    const isPhoto = session.kind === 'photo';
    const isVideo = session.kind === 'video';
    const isMedia = isPhoto || isVideo;

    // Step 12a: verify byte count in RAM.
    if (receivedBytes !== meta.fileSizeBytes || endFrame.totalBytes !== meta.fileSizeBytes) {
      this.abortInboundSession();
      this.sendNack(meta.id, 'SIZE_MISMATCH');
      return;
    }
    // Step 12b: verify SHA-256 in RAM before creating any .part file.
    const memHash = sha256Hex(buffer);
    if (memHash !== meta.checksumSha256 || endFrame.checksumSha256 !== meta.checksumSha256) {
      this.abortInboundSession();
      this.sendNack(meta.id, 'CHECKSUM_MISMATCH');
      return;
    }
    if (isPhoto) {
      // Photo moments are canonical JPEG only; reject disguised bytes before disk.
      if (buffer.byteLength > MAX_PHOTO_INSTANT_BYTES || sniffMediaExtension(buffer) !== 'jpg') {
        this.abortInboundSession();
        this.sendNack(meta.id, 'INVALID_FRAME');
        return;
      }
    }
    if (isVideo) {
      // Video moments must be MP4 (ftyp) within 1.0–30.0 s and 50 MiB.
      if (
        buffer.byteLength > MAX_VIDEO_INSTANT_BYTES ||
        sniffMediaExtension(buffer) !== 'mp4' ||
        !Number.isInteger(meta.durationMs) ||
        meta.durationMs < VIDEO_INSTANT_MIN_MS ||
        meta.durationMs > VIDEO_INSTANT_MAX_MS
      ) {
        this.abortInboundSession();
        this.sendNack(meta.id, 'INVALID_FRAME');
        return;
      }
    }

    // Steps 8 & 13: single write to unique <id>-<nonce>.part -> verify -> atomic move.
    const tempFileName = `${meta.id}-${randomUuidV4()}.part`;
    session.tempFileName = tempFileName;
    const targetDir = isMedia ? 'kisses' : 'vault';
    const targetName = isPhoto
      ? `kiss_${meta.id}.jpg`
      : isVideo
        ? `kiss_${meta.id}.mp4`
        : `${meta.id}.m4a`;

    const writeAndCommit = async () => {
      await this.fs.writeBytes('tmp/transfers', tempFileName, buffer);
      const writtenStat = await this.fs.stat('tmp/transfers', tempFileName);
      if (!writtenStat || writtenStat.sizeBytes !== meta.fileSizeBytes) {
        throw new Error('SIZE_MISMATCH_ON_DISK');
      }
      const diskHash = await this.fs.sha256Hex('tmp/transfers', tempFileName);
      if (diskHash !== meta.checksumSha256) {
        throw new Error('CHECKSUM_MISMATCH_ON_DISK');
      }
      if (!this.syncAllowed || session.aborted) {
        // Backgrounded before rename — leave safe cleanup to teardown/cold-start.
        throw new Error('APP_BACKGROUNDED');
      }
      await this.fs.move('tmp/transfers', tempFileName, targetDir, targetName);
    };

    const writePromise = writeAndCommit();
    session.activeWritePromise = writePromise;
    this.lastWritePromise = writePromise;

    try {
      await writePromise;
      const receivedAt = this.now();
      if (isMedia) {
        // Moments never touch clips/manifest_gen; commit media row only.
        const committed = await this.db.commitReceivedMediaInstant({
          id: meta.id,
          mediaType: isVideo ? 'video' : 'photo',
          durationMs: isVideo ? meta.durationMs : 0,
          isMuted: isVideo ? meta.isMuted === true : false,
          checksumSha256: meta.checksumSha256,
          fileSizeBytes: meta.fileSizeBytes,
          note: meta.memoryNote ?? '',
          moodTag: normalizeMoodTag(meta.moodTag),
          timeOfDayTag: normalizeTimeOfDayTag(meta.contextTag, meta.createdAt),
          createdAtMs: meta.createdAt,
          receivedAt,
        });
        if (!committed) {
          // A delete-for-both tombstone landed during the inbound write.
          await this.fs.deleteIfExists(targetDir, targetName);
          this.activeInbound = null;
          this.inboundBusy = false;
          this.lastWritePromise = null;
          this.sendAck(meta.id, receivedAt);
          return;
        }
        this.callbacks.onPhotoReceived?.(meta.id);
      } else {
        // Step 14: single SQLite tx (upsert clip preserving favorites/play count + bump manifest_gen).
        const committed = await this.db.commitReceivedClip({
          meta,
          expectedLocalDirection,
          localUri: `arsh/vault/${meta.id}.m4a`,
          receivedAt,
        });
        if (!committed) {
          // A delete-for-both tombstone landed during the inbound write.
          await this.fs.deleteIfExists(targetDir, targetName);
          this.activeInbound = null;
          this.inboundBusy = false;
          this.lastWritePromise = null;
          this.sendAck(meta.id, receivedAt);
          return;
        }
        this.callbacks.onClipCommitted?.(meta.id, expectedLocalDirection);
      }
      this.activeInbound = null;
      this.inboundBusy = false;
      this.lastWritePromise = null;
      // Step 15: ACK only AFTER disk commit + SQLite commit.
      this.sendAck(meta.id, receivedAt);
    } catch (err) {
      if (this.tmpCleanupPending) {
        // lifecycle.ts already took ownership of deleting this temp file & releasing mutex.
        return;
      }
      await this.fs.deleteIfExists('tmp/transfers', tempFileName);
      if (isMedia) {
        // Do not leave an uncommitted media orphan if SQLite commit failed.
        try {
          await this.fs.deleteIfExists('kisses', targetName);
        } catch {
          // best effort
        }
      }
      this.activeInbound = null;
      this.inboundBusy = false;
      this.lastWritePromise = null;
      if ((err as Error)?.message !== 'APP_BACKGROUNDED') {
        this.sendNack(meta.id, 'WRITE_ERROR');
      }
    }
  }

  private async onRemoteDeleteClip(frame: DeleteClipFrame): Promise<void> {
    const id = frame.id.toLowerCase();
    if (this.activeInbound?.meta.id === id) {
      this.abortInboundSession();
    }
    if (!(await this.db.isTombstoned(id))) {
      try {
        await this.fs.deleteIfExists('vault', `${id}.m4a`);
      } catch {
        // Tombstone still blocks resurrection even if unlink is best-effort.
      }
      await this.db.deleteClipLocally(id, frame.deletedAt);
      this.callbacks.onClipDeleted?.(id);
    }
    this.sendAck(id, this.now());
  }

  private async onRemoteDeleteMoment(frame: DeleteMomentFrame): Promise<void> {
    const id = frame.id.toLowerCase();
    if (this.activeInbound?.meta.id === id) {
      this.abortInboundSession();
    }
    await this.db.deleteMediaItemWithTombstone(id, frame.deletedAt, this.fs);
    this.callbacks.onMediaDeleted?.(id);
    this.sendAck(id, this.now());
  }

  private abortInboundSession(): void {
    if (!this.activeInbound) return;
    this.activeInbound.aborted = true;
    if (!this.activeInbound.activeWritePromise) {
      this.activeInbound = null;
      this.inboundBusy = false;
    }
  }

  private sendJson(frame: ControlFrame): void {
    if (!this.dc || this.dc.readyState !== 'open') return;
    this.dc.send(serializeControlFrame(frame));
    this.callbacks.onControlSent?.(frame);
  }

  private sendAck(id: string, receivedAt: number): void {
    this.sendJson({ type: 'ACK', v: WIRE_PROTOCOL_VERSION, id, receivedAt });
  }

  private sendNack(id: string | null, reason: NackReason): void {
    this.sendJson({ type: 'NACK', v: WIRE_PROTOCOL_VERSION, id, reason });
  }
}
