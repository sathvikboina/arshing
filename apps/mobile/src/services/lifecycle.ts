// Section 9 lifecycle: cooperative AppState teardown with a bounded wait on
// native filesystem completion, and strict 5-step cold-start recovery.
// Pure TypeScript — transport/wake-lock closing is injected by the runtime.
import {
  MAX_AUDIO_FILE_BYTES,
  QUARANTINE_PURGE_MS,
  TEARDOWN_WAIT_MS,
  type SharedClipMetadata,
} from '../types/models';
import type { FileStore } from '../storage/fs';
import { isSafeUuidV4 } from '../utils/protocol';
import type { TransferEngine } from './transfer';
import type { ManifestSyncService } from './manifestSync';

export interface LifecycleDeps {
  fs: FileStore;
  transfer: TransferEngine;
  manifest: ManifestSyncService;
  closeTransport: () => void;
  releaseWakeLock: () => void;
  runRestoreJournalRecoveryHook: () => Promise<void>; // Phase 3 .arshbak §10.2 recovery
  /** Phase 3 §11: resumes a persisted relink saga on cold start (optional for older tests). */
  resumePendingRelinkSaga?: () => Promise<void>;
  getAllClipIdsAndPresentState: () => Promise<Array<{ id: string; audio_state: string }>>;
  isTombstoned: (id: string) => Promise<boolean>;
  markClipAudioMissing: (id: string) => Promise<void>;
  pruneSeenNoncesAndResumeSagas: () => Promise<void>;
  resetSendingToQueued: () => Promise<void>;
  now?: () => number;
  /** Test hook — production uses TEARDOWN_WAIT_MS (1,500 ms). */
  teardownWaitMs?: number;
}

const UUID_M4A_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.m4a$/i;

/**
 * Section 9.1: Cooperative JS cancellation vs. bounded wait on native write.
 */
export async function handleAppBackgrounded(deps: LifecycleDeps): Promise<void> {
  // 1. Immediately halt scheduling & retry timers.
  deps.transfer.setSyncAllowed(false);
  deps.manifest.cancelAll();

  // 2. Best-effort abort signal to peer before closing the channel.
  const activeSendId = deps.transfer.getActiveOutboundClipId();
  if (activeSendId) {
    deps.transfer.emitBestEffortAbort(activeSendId, 'APP_BACKGROUNDED');
  }

  // 3. Close DataChannel, PeerConnection, Supabase channel & wake lock.
  deps.closeTransport();
  deps.releaseWakeLock();

  // 4. Bounded wait (1,500 ms target) for any active disk write promise.
  const activeWrite = deps.transfer.getActiveInboundWritePromise();
  const activeTempFile = deps.transfer.getActiveInboundTempFile();

  if (!activeWrite) {
    await deps.fs.clearDir('tmp/transfers');
    await deps.resetSendingToQueued();
    deps.transfer.clearIdleInboundState();
    return;
  }

  let settled = false;
  const wrapped = activeWrite.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    }
  );

  let timer: ReturnType<typeof setTimeout> | null = null;
  await Promise.race([
    wrapped,
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, deps.teardownWaitMs ?? TEARDOWN_WAIT_MS);
    }),
  ]);
  if (timer) clearTimeout(timer);

  if (settled) {
    // 5. Settled <= 1.5s: safe to wipe tmp, reset SQLite, release inbound mutex.
    await deps.fs.clearDir('tmp/transfers');
    await deps.resetSendingToQueued();
    deps.transfer.clearIdleInboundState();
  } else {
    // 6. Unsettled > 1.5s: NEVER unlink mid-write or release mutex prematurely.
    await deps.resetSendingToQueued();
    if (activeTempFile) {
      deps.transfer.markStalledCleanupPending(activeTempFile, activeWrite);
    }
  }
}

/** Section 9.2: Strict 5-step cold-start recovery — BEFORE sync or Vault rendering. */
export async function runColdStartRecovery(deps: LifecycleDeps): Promise<void> {
  const now = deps.now ? deps.now() : Date.now();

  // Step 1: Journal-first restore recovery (Phase 3 §10.2 7-case matrix).
  await deps.runRestoreJournalRecoveryHook();

  // Step 2: Unconditional wipe of arsh/tmp/transfers/.
  await deps.fs.clearDir('tmp/transfers');

  // Step 3: Vault / SQLite orphan reconciliation.
  const rows = await deps.getAllClipIdsAndPresentState();
  const rowMap = new Map(rows.map((r) => [r.id.toLowerCase(), r.audio_state]));
  const vaultFiles = await deps.fs.list('vault');
  const vaultSet = new Set(vaultFiles.map((f) => f.name.toLowerCase()));

  for (const file of vaultFiles) {
    const match = UUID_M4A_RE.exec(file.name);
    const clipId = match?.[1]?.toLowerCase();

    // Invalid filename, zero-byte, or oversized -> quarantine with 'invalid_' prefix.
    if (!clipId || !isSafeUuidV4(clipId) || file.sizeBytes < 1 || file.sizeBytes > MAX_AUDIO_FILE_BYTES) {
      await deps.fs.move('vault', file.name, 'quarantine', `invalid_${now}_${file.name}`);
      continue;
    }

    // Valid UUIDv4 .m4a with no SQLite row (crash between rename & commit):
    // NEVER auto-delete; preserve in quarantine for manifest auto-relink.
    if (!rowMap.has(clipId) && !(await deps.isTombstoned(clipId))) {
      await deps.fs.move('vault', file.name, 'quarantine', `${clipId}.m4a`);
    }
  }

  // Purge ONLY invalid/corrupt quarantine entries older than 7 days (never valid UUID orphans).
  const qFiles = await deps.fs.list('quarantine');
  for (const q of qFiles) {
    if (q.name.startsWith('invalid_') && now - q.mtimeMs > QUARANTINE_PURGE_MS) {
      await deps.fs.deleteIfExists('quarantine', q.name);
    }
  }

  // SQLite rows claiming 'present' whose file vanished -> 'missing' so MANIFEST_SYNC heals them.
  for (const r of rows) {
    if (r.audio_state === 'present' && !vaultSet.has(`${r.id.toLowerCase()}.m4a`)) {
      await deps.markClipAudioMissing(r.id);
    }
  }

  // Step 4: Prune seen_nonces & resume pending pairing/relink sagas.
  await deps.pruneSeenNoncesAndResumeSagas();
  if (deps.resumePendingRelinkSaga) {
    await deps.resumePendingRelinkSaga();
  }

  // Step 5: Reset any stuck 'sending' rows from a force-kill back to 'queued'.
  await deps.resetSendingToQueued();
}

/**
 * Auto-relink valid quarantined orphans when MANIFEST_SYNC supplies matching
 * metadata + SHA-256 (size & hash must both match before moving back).
 */
export async function relinkQuarantinedMatches(
  fs: FileStore,
  entries: Array<Pick<SharedClipMetadata, 'id' | 'fileSizeBytes' | 'checksumSha256'>>
): Promise<string[]> {
  const relinked: string[] = [];
  for (const e of entries) {
    if (!isSafeUuidV4(e.id)) continue;
    const qName = `${e.id}.m4a`;
    const stat = await fs.stat('quarantine', qName);
    if (!stat || stat.sizeBytes !== e.fileSizeBytes) continue;
    const hash = await fs.sha256Hex('quarantine', qName);
    if (hash !== e.checksumSha256) continue;
    await fs.move('quarantine', qName, 'vault', qName);
    relinked.push(e.id);
  }
  return relinked;
}
