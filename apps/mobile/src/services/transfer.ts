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
  MAX_SEND_ATTEMPTS,
  RETRY_BACKOFF_MS,
  WIRE_PROTOCOL_VERSION,
  type AckFrame,
  type ClipAbortFrame,
  type ClipEndFrame,
  type ClipMetaFrame,
  type ClipRow,
  type ControlFrame,
  type NackFrame,
  type NackReason,
  type OriginDirection,
  type PairingVerificationState,
  type SyncDataChannel,
} from '../types/models';
import type { ArshDbApi } from '../storage/db';
import type { FileStore } from '../storage/fs';
import { sha256Hex, randomUuidV4 } from '../utils/crypto';
import {
  decodeBinaryAudioFrame,
  encodeBinaryAudioFrame,
  isSafeUuidV4,
  isValidAck,
  isValidClipEnd,
  isValidClipMeta,
  serializeControlFrame,
} from '../utils/protocol';

export interface TransferDb {
  getVerificationState(): Promise<PairingVerificationState>;
  getNextQueuedLiveClip(now: number): Promise<ClipRow | null>;
  getClipById(id: string): Promise<ClipRow | null>;
  isTombstoned(id: string): Promise<boolean>;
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
  }): Promise<void>;
  /** Single SQLite tx: delete row + insert tombstone + bump manifest_gen & tombstone_gen. */
  deleteClipLocally(id: string, now: number): Promise<void>;
}

export function createTransferDb(api: ArshDbApi): TransferDb {
  return {
    getVerificationState: () => api.getVerificationState(),
    getNextQueuedLiveClip: (now) => api.getNextQueuedLiveClip(now),
    getClipById: (id) => api.getClipById(id),
    isTombstoned: (id) => api.isTombstoned(id),
    markSending: (id) => api.markSending(id),
    markMissingFile: (id) => api.markMissingFile(id),
    markDeliveredIfSent: (id, receivedAt) => api.markDeliveredIfSent(id, receivedAt),
    scheduleRetryOrFail: (id, reason, retryable, fixedBackoffMs, now) =>
      api.scheduleRetryOrFail(id, reason, retryable, fixedBackoffMs, now),
    resetSendingToQueued: () => api.resetSendingToQueued(),
    markClipAudioMissing: (id) => api.markClipAudioMissing(id),
    commitReceivedClip: (input) => api.commitReceivedClip(input),
    deleteClipLocally: (id, now) => api.deleteClipLocally(id, now),
  };
}

interface OutboundJob {
  clipId: string;
  isResync: boolean;
}

interface InboundSession {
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
  onClipCommitted?: (id: string) => void;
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
  }

  detachChannel(): void {
    this.syncAllowed = false;
    this.outboundAbort?.abort();
    this.resolveAckWaiter({ kind: 'aborted' });
    this.dc = null;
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
        this.resyncQueue.push({ clipId: id, isResync: true });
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

  /** Test V / Vault delete: local delete while a clip may be actively sending. */
  async deleteClipLocally(id: string): Promise<void> {
    if (this.activeOutboundClipId === id && this.outboundAbort) {
      this.emitBestEffortAbort(id, 'USER_DELETED');
      this.outboundAbort.abort();
      this.resolveAckWaiter({ kind: 'aborted' });
    }
    this.resyncQueue = this.resyncQueue.filter((j) => j.clipId !== id);
    if (this.activeInbound?.meta.id === id && !this.activeInbound.activeWritePromise) {
      this.abortInboundSession();
    }
    await this.fs.deleteIfExists('vault', `${id}.m4a`);
    await this.db.deleteClipLocally(id, this.now());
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
      const liveRow = await this.db.getNextQueuedLiveClip(this.now());
      const job: OutboundJob | null = liveRow
        ? { clipId: liveRow.id, isResync: false }
        : this.resyncQueue.shift() ?? null;
      if (!job) return;
      ranJob = true;
      this.activeOutboundClipId = job.clipId;
      shouldContinue = await this.runSingleOutbound(job, abort.signal);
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
      meta: normalizedMeta,
      expectedLocalDirection,
      buffer: new Uint8Array(normalizedMeta.fileSizeBytes),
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

    // Steps 8 & 13: single write to unique <id>-<nonce>.part -> verify -> atomic move.
    const tempFileName = `${meta.id}-${randomUuidV4()}.part`;
    session.tempFileName = tempFileName;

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
      await this.fs.move('tmp/transfers', tempFileName, 'vault', `${meta.id}.m4a`);
    };

    const writePromise = writeAndCommit();
    session.activeWritePromise = writePromise;
    this.lastWritePromise = writePromise;

    try {
      await writePromise;
      // Step 14: single SQLite tx (upsert clip preserving favorites/play count + bump manifest_gen).
      const receivedAt = this.now();
      await this.db.commitReceivedClip({
        meta,
        expectedLocalDirection,
        localUri: `arsh/vault/${meta.id}.m4a`,
        receivedAt,
      });
      this.callbacks.onClipCommitted?.(meta.id);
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
      this.activeInbound = null;
      this.inboundBusy = false;
      this.lastWritePromise = null;
      if ((err as Error)?.message !== 'APP_BACKGROUNDED') {
        this.sendNack(meta.id, 'WRITE_ERROR');
      }
    }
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
