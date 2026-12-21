// Section 8 snapshot reconciliation (MANIFEST_SYNC). Byte-bounded immutable
// snapshots, 7-row truth table applied in one SQLite transaction, never
// broadcasts local tombstones or personal metadata.
import {
  MANIFEST_COOLDOWN_MS,
  MAX_MANIFEST_FOLLOW_UPS,
  MAX_MANIFEST_PAGE_BYTES,
  MAX_MANIFEST_PAGE_ENTRIES,
  MAX_MANIFEST_WANT_IDS,
  WIRE_PROTOCOL_VERSION,
  type ClipRow,
  type ManifestAbortFrame,
  type ManifestBeginFrame,
  type ManifestEndFrame,
  type ManifestPageFrame,
  type ManifestWantFrame,
  type SharedClipMetadata,
} from '../types/models';
import type { ArshDbApi } from '../storage/db';
import { randomUuidV4, sha256Hex } from '../utils/crypto';
import {
  canonicalizeManifestEntries,
  isSafeUuidV4,
  isSha256Hex,
  isValidSharedMetadata,
  serializeControlFrame,
  utf8ByteLength,
} from '../utils/protocol';

export interface ManifestDb {
  /** Single read transaction returning manifest_gen + all clips ordered by id ASC (NO tombstones!). */
  readSnapshot(): Promise<{ manifestGen: number; clips: ClipRow[] }>;
  getManifestGen(): Promise<number>;
  getTombstoneCount(): Promise<number>;
  /** Single write transaction applying the 7-row truth table. Returns IDs to request via MANIFEST_WANT. */
  applyRemoteSnapshot(
    entries: SharedClipMetadata[],
    relinkedIds?: string[]
  ): Promise<{ wantMissingIds: string[]; wantRepairIds: string[]; relinkedIds: string[] }>;
}

export function createManifestDb(api: ArshDbApi): ManifestDb {
  return {
    readSnapshot: () => api.readManifestSnapshot(),
    getManifestGen: () => api.getManifestGen(),
    getTombstoneCount: () => api.getTombstoneCount(),
    applyRemoteSnapshot: (entries, relinkedIds) => api.applyRemoteSnapshot(entries, relinkedIds),
  };
}

export interface TombstoneStatus {
  count: number;
  warn20k: boolean;
  ledger50k: boolean;
}

export function getTombstoneStatus(count: number): TombstoneStatus {
  return { count, warn20k: count >= 20_000, ledger50k: count > 50_000 };
}

/** Convenience helper — count + non-blocking diagnostics flags (spec §8.4). */
export async function getTombstoneCount(db: ManifestDb): Promise<TombstoneStatus> {
  return getTombstoneStatus(await db.getTombstoneCount());
}

interface IncomingSnapshotState {
  snapshotId: string;
  manifestGen: number;
  totalPages: number;
  totalClipCount: number;
  digestSha256: string;
  nextPageIndex: number;
  entries: SharedClipMetadata[];
}

export interface ManifestSyncCallbacks {
  onQuarantineRelinkAttempt?: (entries: SharedClipMetadata[]) => Promise<string[]>;
  now?: () => number;
}

export class ManifestSyncService {
  private incoming: IncomingSnapshotState | null = null;
  private isSending = false;
  private followUpCount = 0;
  private cooldownUntil = 0;
  private cooldownTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly db: ManifestDb,
    private readonly sendJson: (json: string) => void,
    private readonly onWantIds: (ids: string[]) => void,
    private readonly callbacks: ManifestSyncCallbacks = {}
  ) {}

  private now(): number {
    return this.callbacks.now ? this.callbacks.now() : Date.now();
  }

  /** Called by Settings / diagnostics — never silently evicts or blocks deletion. */
  async getTombstoneStatus(): Promise<TombstoneStatus> {
    return getTombstoneCount(this.db);
  }

  getCooldownUntil(): number {
    return this.cooldownUntil;
  }

  getFollowUpCount(): number {
    return this.followUpCount;
  }

  isSnapshotInProgress(): boolean {
    return this.incoming !== null;
  }

  /** Build byte-bounded MANIFEST_PAGE frames strictly <= 61,440 UTF-8 bytes & <= 400 entries. */
  static paginateEntries(snapshotId: string, entries: SharedClipMetadata[]): ManifestPageFrame[] {
    if (entries.length === 0) return [];
    const pages: ManifestPageFrame[] = [];
    let currentEntries: SharedClipMetadata[] = [];
    let pageIndex = 0;

    for (const entry of entries) {
      // Reject any standalone entry that alone breaks the 60 KB cap.
      const singleCandidate: ManifestPageFrame = {
        type: 'MANIFEST_PAGE',
        v: WIRE_PROTOCOL_VERSION,
        snapshotId,
        pageIndex,
        entries: [entry],
      };
      if (utf8ByteLength(JSON.stringify(singleCandidate)) > MAX_MANIFEST_PAGE_BYTES) {
        throw new Error(`MANIFEST_ENTRY_EXCEEDS_60KB:${entry.id}`);
      }

      const candidate: ManifestPageFrame = {
        type: 'MANIFEST_PAGE',
        v: WIRE_PROTOCOL_VERSION,
        snapshotId,
        pageIndex,
        entries: [...currentEntries, entry],
      };
      const fitsCount = candidate.entries.length <= MAX_MANIFEST_PAGE_ENTRIES;
      const fitsBytes = utf8ByteLength(JSON.stringify(candidate)) <= MAX_MANIFEST_PAGE_BYTES;

      if (currentEntries.length > 0 && (!fitsCount || !fitsBytes)) {
        pages.push({
          type: 'MANIFEST_PAGE',
          v: WIRE_PROTOCOL_VERSION,
          snapshotId,
          pageIndex,
          entries: currentEntries,
        });
        pageIndex += 1;
        currentEntries = [entry];
      } else {
        currentEntries.push(entry);
      }
    }

    if (currentEntries.length > 0) {
      pages.push({
        type: 'MANIFEST_PAGE',
        v: WIRE_PROTOCOL_VERSION,
        snapshotId,
        pageIndex,
        entries: currentEntries,
      });
    }
    return pages;
  }

  /**
   * Freeze a snapshot in one read tx, send BEGIN -> PAGE* -> END. If
   * manifest_gen mutated mid-snapshot, run at most 2 consecutive follow-ups,
   * then cool down for 5s (Tests Z & AA).
   */
  async sendSnapshot(isFollowUp = false): Promise<void> {
    if (this.isSending) return;
    if (this.now() < this.cooldownUntil) {
      this.scheduleAfterCooldown();
      return;
    }
    if (!isFollowUp) {
      this.followUpCount = 0;
    }

    this.isSending = true;
    let frozenGen = 0;
    try {
      const snap = await this.db.readSnapshot();
      frozenGen = snap.manifestGen;

      // Project strictly shared metadata — NEVER tombstones, local_uri, or personal fields.
      const shared: SharedClipMetadata[] = snap.clips.map((c) => ({
        id: c.id,
        originDirection: c.direction === 'sent' ? 'sent_by_sender' : 'originally_from_peer',
        createdAt: c.created_at,
        durationMs: c.duration_ms,
        fileSizeBytes: c.file_size_bytes,
        checksumSha256: c.checksum_sha256,
        contextTag: c.context_tag,
        memoryNote: c.memory_note,
        deliveredAt: c.delivered_at,
        receivedAt: c.received_at,
        peerHasPlayableAudio: c.audio_state === 'present',
      }));

      const snapshotId = randomUuidV4();
      const digestSha256 = sha256Hex(canonicalizeManifestEntries(shared));
      const pages = ManifestSyncService.paginateEntries(snapshotId, shared);

      const begin: ManifestBeginFrame = {
        type: 'MANIFEST_BEGIN',
        v: WIRE_PROTOCOL_VERSION,
        snapshotId,
        manifestGen: frozenGen,
        totalPages: pages.length,
        totalClipCount: shared.length,
        digestSha256,
      };
      this.sendJson(serializeControlFrame(begin));
      for (const page of pages) {
        this.sendJson(serializeControlFrame(page));
      }
      const end: ManifestEndFrame = {
        type: 'MANIFEST_END',
        v: WIRE_PROTOCOL_VERSION,
        snapshotId,
        totalPages: pages.length,
        totalClipCount: shared.length,
        digestSha256,
      };
      this.sendJson(serializeControlFrame(end));
    } finally {
      this.isSending = false;
    }

    // Shared metadata or tombstone mutations bump manifest_gen; favorites never do.
    const latestGen = await this.db.getManifestGen();
    if (latestGen !== frozenGen) {
      if (this.followUpCount < MAX_MANIFEST_FOLLOW_UPS) {
        this.followUpCount += 1;
        await this.sendSnapshot(true);
      } else {
        this.followUpCount = 0;
        this.cooldownUntil = this.now() + MANIFEST_COOLDOWN_MS;
        this.scheduleAfterCooldown();
      }
    }
  }

  private scheduleAfterCooldown(): void {
    if (this.cooldownTimer) return;
    const wait = Math.max(0, this.cooldownUntil - this.now());
    this.cooldownTimer = setTimeout(() => {
      this.cooldownTimer = null;
      void this.sendSnapshot(false);
    }, wait);
  }

  cancelAll(): void {
    if (this.cooldownTimer) {
      clearTimeout(this.cooldownTimer);
      this.cooldownTimer = null;
    }
    this.incoming = null;
  }

  async handleFrame(
    frame:
      | ManifestBeginFrame
      | ManifestPageFrame
      | ManifestEndFrame
      | ManifestWantFrame
      | ManifestAbortFrame
  ): Promise<void> {
    if (!frame || typeof frame !== 'object') return;
    switch (frame.type) {
      case 'MANIFEST_BEGIN': {
        if (
          !isSafeUuidV4(frame.snapshotId) ||
          !Number.isInteger(frame.totalPages) ||
          frame.totalPages < 0 ||
          !Number.isInteger(frame.totalClipCount) ||
          frame.totalClipCount < 0 ||
          !isSha256Hex(frame.digestSha256) ||
          !Number.isInteger(frame.manifestGen)
        ) {
          this.abortIncoming(
            isSafeUuidV4(frame.snapshotId) ? frame.snapshotId : '00000000-0000-4000-8000-000000000000',
            'SCHEMA_ERROR'
          );
          return;
        }
        this.incoming = {
          snapshotId: frame.snapshotId,
          manifestGen: frame.manifestGen,
          totalPages: frame.totalPages,
          totalClipCount: frame.totalClipCount,
          digestSha256: frame.digestSha256,
          nextPageIndex: 0,
          entries: [],
        };
        return;
      }

      case 'MANIFEST_PAGE': {
        const inc = this.incoming;
        if (!inc || inc.snapshotId !== frame.snapshotId || frame.pageIndex !== inc.nextPageIndex) {
          this.abortIncoming(
            isSafeUuidV4(frame.snapshotId) ? frame.snapshotId : '00000000-0000-4000-8000-000000000000',
            'INVALID_SEQUENCE'
          );
          return;
        }
        if (
          !Array.isArray(frame.entries) ||
          frame.entries.length > MAX_MANIFEST_PAGE_ENTRIES ||
          !frame.entries.every(isValidSharedMetadata)
        ) {
          this.abortIncoming(frame.snapshotId, 'SCHEMA_ERROR');
          return;
        }
        inc.entries.push(...frame.entries);
        inc.nextPageIndex += 1;
        return;
      }

      case 'MANIFEST_END': {
        const inc = this.incoming;
        if (
          !inc ||
          inc.snapshotId !== frame.snapshotId ||
          inc.nextPageIndex !== inc.totalPages ||
          frame.totalPages !== inc.totalPages ||
          inc.entries.length !== inc.totalClipCount ||
          frame.totalClipCount !== inc.totalClipCount
        ) {
          this.abortIncoming(
            isSafeUuidV4(frame.snapshotId) ? frame.snapshotId : '00000000-0000-4000-8000-000000000000',
            'INVALID_SEQUENCE'
          );
          return;
        }
        const computed = sha256Hex(canonicalizeManifestEntries(inc.entries));
        if (computed !== inc.digestSha256 || computed !== frame.digestSha256) {
          this.abortIncoming(frame.snapshotId, 'DIGEST_MISMATCH');
          return;
        }

        const completedEntries = inc.entries;
        const snapshotId = inc.snapshotId;
        this.incoming = null;

        // Relink valid quarantined orphan files before applying the truth table.
        let relinkedIds: string[] = [];
        if (this.callbacks.onQuarantineRelinkAttempt) {
          try {
            relinkedIds = await this.callbacks.onQuarantineRelinkAttempt(completedEntries);
          } catch {
            relinkedIds = [];
          }
        }

        const result = await this.db.applyRemoteSnapshot(completedEntries, relinkedIds);
        const allWanted = [...result.wantMissingIds, ...result.wantRepairIds];
        const wantIds = allWanted.slice(0, MAX_MANIFEST_WANT_IDS);
        if (wantIds.length > 0) {
          const want: ManifestWantFrame = {
            type: 'MANIFEST_WANT',
            v: WIRE_PROTOCOL_VERSION,
            snapshotId,
            requestedIds: wantIds,
            maxRequestSize: MAX_MANIFEST_WANT_IDS,
            audioRequired: true,
            reason: result.wantMissingIds.length > 0 ? 'missing_local' : 'corrupt_repair',
            snapshotComplete: wantIds.length === allWanted.length,
          };
          this.sendJson(serializeControlFrame(want));
        }
        return;
      }

      case 'MANIFEST_WANT': {
        if (!Array.isArray(frame.requestedIds)) return;
        const validIds = frame.requestedIds.filter((id) => isSafeUuidV4(id)).slice(0, MAX_MANIFEST_WANT_IDS);
        if (validIds.length > 0) this.onWantIds(validIds);
        return;
      }

      case 'MANIFEST_ABORT':
        if (this.incoming?.snapshotId === frame.snapshotId) {
          this.incoming = null;
        }
        return;
    }
  }

  private abortIncoming(snapshotId: string, reason: ManifestAbortFrame['reason']): void {
    this.incoming = null;
    this.sendJson(
      serializeControlFrame({ type: 'MANIFEST_ABORT', v: WIRE_PROTOCOL_VERSION, snapshotId, reason })
    );
  }
}
