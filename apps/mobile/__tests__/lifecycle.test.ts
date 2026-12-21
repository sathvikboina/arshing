// Phase 2 lifecycle tests W (backgrounding) and X (force-kill cold start),
// plus the production FileStore adapter contract.
import {
  makeIsolatedFileStore,
  makePhone,
  seedSentClip,
  setMtime,
  sleep,
  waitFor,
  freshFileStore,
} from './helpers';
import {
  handleAppBackgrounded,
  relinkQuarantinedMatches,
  runColdStartRecovery,
  type LifecycleDeps,
} from '../src/services/lifecycle';
import { TransferEngine } from '../src/services/transfer';
import type { ManifestSyncService } from '../src/services/manifestSync';
import { randomUuidV4, sha256Hex } from '../src/utils/crypto';
import * as nodePath from 'node:path';

function makeDeps(
  phone: Awaited<ReturnType<typeof makePhone>>,
  fs: ReturnType<typeof makeIsolatedFileStore>['fs'],
  engine: TransferEngine,
  overrides: Partial<LifecycleDeps> = {}
): LifecycleDeps {
  const manifest = { cancelAll: jest.fn() } as unknown as ManifestSyncService;
  return {
    fs,
    transfer: engine,
    manifest,
    closeTransport: jest.fn(),
    releaseWakeLock: jest.fn(),
    runRestoreJournalRecoveryHook: async () => undefined,
    getAllClipIdsAndPresentState: () => phone.api.getAllClipIdsAndPresentState(),
    isTombstoned: (id) => phone.api.isTombstoned(id),
    markClipAudioMissing: (id) => phone.api.markClipAudioMissing(id),
    pruneSeenNoncesAndResumeSagas: async () => undefined,
    resetSendingToQueued: () => phone.api.resetSendingToQueued(),
    ...overrides,
  };
}

describe('W: AppState backgrounding teardown', () => {
  test('normal: settled write wipes tmp, resets sending->queued, releases mutex', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const { id } = await seedSentClip(phone, fs);
    await phone.api.markSending(id);
    await fs.writeBytes('tmp/transfers', 'stale.part', new Uint8Array([1, 2, 3]));

    const engine = new TransferEngine(phone.transferDb, fs);
    const deps = makeDeps(phone, fs, engine);
    const closeTransport = deps.closeTransport as jest.Mock;
    const releaseWakeLock = deps.releaseWakeLock as jest.Mock;
    const manifest = deps.manifest as unknown as { cancelAll: jest.Mock };
    const clearIdleSpy = jest.spyOn(engine, 'clearIdleInboundState');
    const stalledSpy = jest.spyOn(engine, 'markStalledCleanupPending');

    await handleAppBackgrounded(deps);

    expect(manifest.cancelAll).toHaveBeenCalledTimes(1);
    expect(closeTransport).toHaveBeenCalledTimes(1);
    expect(releaseWakeLock).toHaveBeenCalledTimes(1);
    expect(clearIdleSpy).toHaveBeenCalledTimes(1);
    expect(stalledSpy).not.toHaveBeenCalled();
    expect(await fs.list('tmp/transfers')).toHaveLength(0);
    expect((await phone.api.getClipById(id))?.transfer_state).toBe('queued');
  });

  test('stalled >1.5s: never unlinks mid-write; marks tmpCleanupPending; cleans up on settle', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const { id } = await seedSentClip(phone, fs);
    await phone.api.markSending(id);
    await fs.writeBytes('tmp/transfers', 'stall.part', new Uint8Array([9, 9, 9]));

    let resolveWrite!: () => void;
    const activeWrite = new Promise<void>((resolve) => {
      resolveWrite = resolve;
    });

    const engine = new TransferEngine(phone.transferDb, fs);
    engine.getActiveInboundWritePromise = () => activeWrite;
    engine.getActiveInboundTempFile = () => 'stall.part';

    const deps = makeDeps(phone, fs, engine, { teardownWaitMs: 40 });
    const start = Date.now();
    await handleAppBackgrounded(deps);
    expect(Date.now() - start).toBeGreaterThanOrEqual(30);

    // Still unresolved: temp file must still exist and mutex not released yet.
    expect(await fs.exists('tmp/transfers', 'stall.part')).toBe(true);
    expect(engine.tmpCleanupPending).toBe(true);
    expect((await phone.api.getClipById(id))?.transfer_state).toBe('queued');

    // Once the native write settles, the specific temp file is deleted and mutex released.
    resolveWrite();
    await waitFor(() => !engine.tmpCleanupPending);
    expect(await fs.exists('tmp/transfers', 'stall.part')).toBe(false);
  });
});

describe('X: force-kill cold-start recovery', () => {
  test('strict 5-step recovery: restore hook -> tmp wipe -> orphan quarantine -> prune/resume -> reset sending', async () => {
    const now = Date.now();
    const phone = await makePhone('Phone');
    const { fs, rootDir } = makeIsolatedFileStore();

    // Row sending (force-killed mid-transfer) + row present whose file vanished.
    const sending = await seedSentClip(phone, fs);
    await phone.api.markSending(sending.id);
    const missing = await seedSentClip(phone, fs);
    await fs.deleteIfExists('vault', `${missing.id}.m4a`);

    // Valid UUID orphan (crash between rename and DB commit) — must be quarantined.
    const orphanId = randomUuidV4();
    const orphanBytes = new Uint8Array([5, 6, 7, 8]);
    await fs.writeBytes('vault', `${orphanId}.m4a`, orphanBytes);

    // Invalid filename, zero-byte, and oversized files in vault.
    await fs.writeBytes('vault', 'evil.txt', new Uint8Array([1]));
    const zeroId = randomUuidV4();
    await fs.writeBytes('vault', `${zeroId}.m4a`, new Uint8Array());
    const oversizedId = randomUuidV4();
    await fs.writeBytes('vault', `${oversizedId}.m4a`, new Uint8Array(262_145));

    // Tombstoned id file must not be treated as an orphan (and not deleted).
    const tombId = randomUuidV4();
    await phone.api.deleteClipLocally(tombId, now - 1000);
    await fs.writeBytes('vault', `${tombId}.m4a`, new Uint8Array([1, 2]));

    // Leftover temp transfer files.
    await fs.writeBytes('tmp/transfers', 'old.part', new Uint8Array([1, 2, 3]));
    await fs.writeBytes('tmp/transfers', `${randomUuidV4()}-nonce.part`, new Uint8Array([4]));

    // Quarantine entries: old invalid (purge), fresh invalid (keep), old valid UUID (keep).
    await fs.writeBytes('quarantine', 'invalid_old.m4a', new Uint8Array([1]));
    setMtime(nodePath.join(rootDir, 'arsh/quarantine/invalid_old.m4a'), now - 8 * 24 * 3600_000);
    await fs.writeBytes('quarantine', 'invalid_fresh.m4a', new Uint8Array([1]));
    const oldOrphanId = randomUuidV4();
    await fs.writeBytes('quarantine', `${oldOrphanId}.m4a`, new Uint8Array([1, 2]));
    setMtime(nodePath.join(rootDir, 'arsh/quarantine', `${oldOrphanId}.m4a`), now - 30 * 24 * 3600_000);

    // Nonces: old pruned, fresh kept.
    await phone.api.rememberNonce('old-nonce', now - 11 * 60_000);
    await phone.api.rememberNonce('fresh-nonce', now - 60_000);

    const engine = new TransferEngine(phone.transferDb, fs);
    const order: string[] = [];
    const deps = makeDeps(phone, fs, engine, {
      now: () => now,
      runRestoreJournalRecoveryHook: async () => {
        order.push('restore');
        // Step 1 runs before tmp wipe.
        expect(await fs.exists('tmp/transfers', 'old.part')).toBe(true);
      },
      pruneSeenNoncesAndResumeSagas: async () => {
        order.push('prune');
        await phone.api.pruneSeenNonces(now - 10 * 60_000);
      },
    });

    await runColdStartRecovery(deps);
    expect(order).toEqual(['restore', 'prune']);

    // Step 2: tmp wiped unconditionally.
    expect(await fs.list('tmp/transfers')).toHaveLength(0);

    // Step 3: vault reconciliation.
    const vaultNames = (await fs.list('vault')).map((f) => f.name).sort();
    expect(vaultNames).not.toContain(`${orphanId}.m4a`);
    expect(vaultNames).not.toContain('evil.txt');
    expect(vaultNames).not.toContain(`${zeroId}.m4a`);
    expect(vaultNames).not.toContain(`${oversizedId}.m4a`);
    expect(vaultNames).toContain(`${tombId}.m4a`);
    expect(vaultNames).toContain(`${sending.id}.m4a`);

    const quarantineNames = (await fs.list('quarantine')).map((f) => f.name);
    expect(quarantineNames).toContain(`${orphanId}.m4a`);
    expect(quarantineNames).toContain(`invalid_${now}_evil.txt`);
    expect(quarantineNames).toContain(`invalid_${now}_${zeroId}.m4a`);
    expect(quarantineNames).toContain(`invalid_${now}_${oversizedId}.m4a`);
    expect(quarantineNames).not.toContain('invalid_old.m4a');
    expect(quarantineNames).toContain('invalid_fresh.m4a');
    expect(quarantineNames).toContain(`${oldOrphanId}.m4a`);

    // SQLite row with missing file transitions to missing.
    const missingRow = (await phone.api.getClipById(missing.id))!;
    expect(missingRow.audio_state).toBe('missing');
    expect(missingRow.local_uri).toBeNull();

    // Step 4: nonce pruning.
    expect(await phone.api.isNonceSeen('old-nonce')).toBe(false);
    expect(await phone.api.isNonceSeen('fresh-nonce')).toBe(true);

    // Step 5: stuck sending row reset to queued.
    expect((await phone.api.getClipById(sending.id))?.transfer_state).toBe('queued');

    // Auto-relink: valid quarantined orphan with matching metadata + SHA-256 returns to vault.
    const relinked = await relinkQuarantinedMatches(fs, [
      {
        id: orphanId,
        fileSizeBytes: orphanBytes.byteLength,
        checksumSha256: sha256Hex(orphanBytes),
      },
      {
        id: randomUuidV4(),
        fileSizeBytes: 4,
        checksumSha256: sha256Hex('nope'),
      },
    ]);
    expect(relinked).toEqual([orphanId]);
    expect(await fs.exists('vault', `${orphanId}.m4a`)).toBe(true);
    expect(await fs.exists('quarantine', `${orphanId}.m4a`)).toBe(false);
  });
});

describe('FileStore production adapter contract', () => {
  test('write/read/stat/digest/move/list/delete/clear + unsafe filename rejection', async () => {
    const fs = freshFileStore();
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    const id = randomUuidV4();
    const name = `${id}.m4a`;

    expect(await fs.exists('vault', name)).toBe(false);
    expect(await fs.stat('vault', name)).toBeNull();
    await fs.writeBytes('vault', name, data);
    expect(await fs.exists('vault', name)).toBe(true);
    const st = (await fs.stat('vault', name))!;
    expect(st.sizeBytes).toBe(5);
    expect(st.mtimeMs).toBeGreaterThan(0);
    expect(Array.from(await fs.readBytes('vault', name))).toEqual([1, 2, 3, 4, 5]);
    expect(await fs.sha256Hex('vault', name)).toBe(sha256Hex(data));
    expect((await fs.list('vault')).map((f) => f.name)).toContain(name);

    await fs.writeBytes('tmp/transfers', `${id}-nonce.part`, data);
    await fs.move('tmp/transfers', `${id}-nonce.part`, 'quarantine', `${id}.m4a`);
    expect(await fs.exists('tmp/transfers', `${id}-nonce.part`)).toBe(false);
    expect(await fs.exists('quarantine', `${id}.m4a`)).toBe(true);

    await fs.deleteIfExists('quarantine', `${id}.m4a`);
    await fs.deleteIfExists('quarantine', `${id}.m4a`); // idempotent
    expect(await fs.exists('quarantine', `${id}.m4a`)).toBe(false);

    await fs.writeBytes('tmp/transfers', 'a.part', data);
    await fs.writeBytes('tmp/transfers', 'b.part', data);
    await fs.clearDir('tmp/transfers');
    expect(await fs.list('tmp/transfers')).toHaveLength(0);

    await expect(fs.writeBytes('vault', '../evil', data)).rejects.toThrow('UNSAFE_FILENAME');
    await expect(fs.readBytes('vault', 'a/b')).rejects.toThrow('UNSAFE_FILENAME');
    expect(await fs.getFreeDiskBytes()).toBeGreaterThan(0);
  });
});

// Keep sleep imported for potential timing diagnostics.
void sleep;
