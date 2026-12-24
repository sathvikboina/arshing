// Phase 3 Tests AF–AH: journal-first restore, 7-case cold-start recovery
// matrix, pre-existing Vault protection, and orphaned Vault file relinking.
import { createArshbak, type BackupClip, type BackupPayload } from '../src/backup/arshbak';
import { recoverRestoreJournal, restoreFromArshbak, type RestoreJournal } from '../src/services/restore';
import {
  relinkQuarantinedMatches,
  runColdStartRecovery,
  type LifecycleDeps,
} from '../src/services/lifecycle';
import { TransferEngine } from '../src/services/transfer';
import type { ManifestSyncService } from '../src/services/manifestSync';
import { makeIsolatedFileStore, makePhone, seedSentClip } from './helpers';
import { randomUuidV4, sha256Hex } from '../src/utils/crypto';

const PASSWORD = 'correct-horse-battery';

function clipMeta(
  id: string,
  bytes: Uint8Array,
  overrides: Partial<BackupClip> = {}
): BackupClip {
  return {
    id,
    direction: 'received',
    audio_state: 'present',
    file_size_bytes: bytes.byteLength,
    duration_ms: 4_000,
    checksum_sha256: sha256Hex(bytes),
    context_tag: 'Evening',
    memory_note: null,
    created_at: 1_700_000_000_000,
    delivered_at: null,
    received_at: 1_700_000_005_000,
    is_favorite: 0,
    played_count: 0,
    last_played_at: null,
    ...overrides,
  };
}

function payloadFor(
  clips: BackupClip[],
  audioFiles: Map<string, Uint8Array>,
  tombstones: BackupPayload['tombstones'] = []
): BackupPayload {
  return {
    manifest: {
      version: 1,
      exportedAt: 1_700_000_010_000,
      myName: 'Me',
      partnerName: 'Partner',
      pairingVersion: 1,
    },
    clips,
    tombstones,
    audioFiles,
  };
}

async function writeJournal(
  fs: ReturnType<typeof makeIsolatedFileStore>['fs'],
  journal: RestoreJournal
): Promise<void> {
  await fs.writeBytes(
    'restore_staging',
    'journal.json',
    new TextEncoder().encode(JSON.stringify(journal))
  );
}

describe('AF: crash before journal creation', () => {
  test('staging dir without journal.json is wiped along with vault *.restore.tmp', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const existing = await seedSentClip(phone, fs);
    await fs.writeBytes('restore_staging', 'junk.m4a', new Uint8Array([9, 9, 9]));
    await fs.writeBytes('vault', `${randomUuidV4()}.restore.tmp`, new Uint8Array([1, 2]));

    const outcome = await recoverRestoreJournal(fs, phone.api);
    expect(outcome.recovered).toBe(true);
    expect(await fs.list('restore_staging')).toHaveLength(0);
    expect(await fs.list('vault')).toHaveLength(1);
    expect(await fs.exists('vault', `${existing.id}.m4a`)).toBe(true);
    expect((await phone.api.getClipById(existing.id))?.audio_state).toBe('present');
  });

  test('invalid/truncated journal is discarded without touching Vault', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const existing = await seedSentClip(phone, fs);
    await fs.writeBytes('restore_staging', 'journal.json', new TextEncoder().encode('{bad'));
    await fs.writeBytes('vault', `${randomUuidV4()}.restore.tmp`, new Uint8Array([1]));

    await recoverRestoreJournal(fs, phone.api);
    expect(await fs.list('restore_staging')).toHaveLength(0);
    expect(await fs.list('vault')).toHaveLength(1);
    expect(await fs.exists('vault', `${existing.id}.m4a`)).toBe(true);
  });
});

describe('AG: crash during every restore stage', () => {
  test('preparing and extracting stages wipe staging + vault tmp, zero Vault/DB mutation', async () => {
    for (const stage of ['preparing', 'extracting'] as const) {
      const phone = await makePhone('Phone');
      const { fs } = makeIsolatedFileStore();
      const existing = await seedSentClip(phone, fs);
      const newId = randomUuidV4();
      await fs.writeBytes('restore_staging', `${newId}.m4a`, new Uint8Array([1, 2, 3]));
      await fs.writeBytes('vault', `${newId}.restore.tmp`, new Uint8Array([1, 2, 3]));
      await writeJournal(fs, {
        version: 1,
        stage,
        createdAt: Date.now(),
        preExistingVaultIds: [existing.id],
        extractedIds: [],
        copiedUncommittedIds: [],
      });

      const outcome = await recoverRestoreJournal(fs, phone.api);
      expect(outcome.recovered).toBe(true);
      expect(await fs.list('restore_staging')).toHaveLength(0);
      expect(await fs.list('vault')).toHaveLength(1);
      expect(await fs.exists('vault', `${existing.id}.m4a`)).toBe(true);
      expect(await phone.api.getClipById(newId)).toBeNull();
    }
  });

  test('copying_files with intact staging resumes idempotent copy and DB commit', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const existing = await seedSentClip(phone, fs);
    const existingBytes = await fs.readBytes('vault', `${existing.id}.m4a`);
    const newId = randomUuidV4();
    const newBytes = new Uint8Array([4, 5, 6, 7, 8]);
    await fs.writeBytes('restore_staging', `${newId}.m4a`, newBytes);
    // Simulate a crash after one copied file landed in Vault.
    await fs.writeBytes('vault', `${newId}.m4a`, newBytes);
    await fs.writeBytes('vault', `${randomUuidV4()}.restore.tmp`, new Uint8Array([0]));

    const clips = [
      clipMeta(existing.id, existingBytes, { direction: 'sent' }),
      clipMeta(newId, newBytes, { direction: 'received' }),
    ];
    const tombId = randomUuidV4();
    await writeJournal(fs, {
      version: 1,
      stage: 'copying_files',
      createdAt: Date.now(),
      preExistingVaultIds: [existing.id],
      extractedIds: [newId],
      copiedUncommittedIds: [newId],
      clips,
      tombstones: [{ id: tombId, deleted_at: 1_700_000_020_000 }],
    });

    const beforeGen = await phone.api.getManifestGen();
    const outcome = await recoverRestoreJournal(fs, phone.api);
    expect(outcome.recovered).toBe(true);
    expect(await fs.list('restore_staging')).toHaveLength(0);
    // Pre-existing file is byte-for-byte untouched.
    expect(Array.from(await fs.readBytes('vault', `${existing.id}.m4a`))).toEqual(
      Array.from(existingBytes)
    );
    const restored = await phone.api.getClipById(newId);
    expect(restored?.audio_state).toBe('present');
    expect(restored?.direction).toBe('received');
    expect(await phone.api.isTombstoned(tombId)).toBe(true);
    expect(await phone.api.getManifestGen()).toBe(beforeGen + 1);
  });

  test('copying_files with corrupted staging rolls back only copiedUncommittedIds', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const existing = await seedSentClip(phone, fs);
    const newId = randomUuidV4();
    const expected = new Uint8Array([1, 2, 3, 4]);
    // Corrupt staging bytes so SHA-256 verification fails.
    await fs.writeBytes('restore_staging', `${newId}.m4a`, new Uint8Array([9, 9, 9, 9]));
    await fs.writeBytes('vault', `${newId}.m4a`, expected);
    await writeJournal(fs, {
      version: 1,
      stage: 'copying_files',
      createdAt: Date.now(),
      preExistingVaultIds: [existing.id],
      extractedIds: [newId],
      copiedUncommittedIds: [newId],
      clips: [clipMeta(newId, expected)],
      tombstones: [],
    });

    await recoverRestoreJournal(fs, phone.api);
    expect(await fs.exists('vault', `${newId}.m4a`)).toBe(false);
    expect(await fs.exists('vault', `${existing.id}.m4a`)).toBe(true);
    expect(await phone.api.getClipById(newId)).toBeNull();
    expect(await fs.list('restore_staging')).toHaveLength(0);
  });

  test('files_copied verifies SHA-256 and commits INSERT OR IGNORE metadata', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const existing = await seedSentClip(phone, fs);
    const existingBytes = await fs.readBytes('vault', `${existing.id}.m4a`);
    const newId = randomUuidV4();
    const newBytes = new Uint8Array([11, 12, 13]);
    await fs.writeBytes('restore_staging', `${newId}.m4a`, newBytes);
    await fs.writeBytes('vault', `${newId}.m4a`, newBytes);
    await writeJournal(fs, {
      version: 1,
      stage: 'files_copied',
      createdAt: Date.now(),
      preExistingVaultIds: [existing.id],
      extractedIds: [newId],
      copiedUncommittedIds: [newId],
      clips: [
        clipMeta(existing.id, existingBytes, { direction: 'sent' }),
        clipMeta(newId, newBytes, { direction: 'received' }),
      ],
      tombstones: [],
    });

    const outcome = await recoverRestoreJournal(fs, phone.api);
    expect(outcome.recovered).toBe(true);
    expect(await fs.list('restore_staging')).toHaveLength(0);
    expect((await phone.api.getClipById(newId))?.direction).toBe('received');
    expect((await phone.api.getClipById(existing.id))?.direction).toBe('sent');
  });

  test('db_committed leftovers are cleaned immediately without DB mutation', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const existing = await seedSentClip(phone, fs);
    const newId = randomUuidV4();
    await fs.writeBytes('restore_staging', `${newId}.m4a`, new Uint8Array([1]));
    await fs.writeBytes('vault', `${newId}.restore.tmp`, new Uint8Array([1]));
    await writeJournal(fs, {
      version: 1,
      stage: 'db_committed',
      createdAt: Date.now(),
      preExistingVaultIds: [existing.id],
      extractedIds: [newId],
      copiedUncommittedIds: [newId],
      clips: [clipMeta(newId, new Uint8Array([1]))],
      tombstones: [],
    });

    await recoverRestoreJournal(fs, phone.api);
    expect(await fs.list('restore_staging')).toHaveLength(0);
    expect(await fs.exists('vault', `${newId}.restore.tmp`)).toBe(false);
    expect(await phone.api.getClipById(newId)).toBeNull();
  });

  test('full restore preserves pre-existing Vault recording and restores new directions', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const existing = await seedSentClip(phone, fs);
    const existingBytes = await fs.readBytes('vault', `${existing.id}.m4a`);

    const newId = randomUuidV4();
    const newBytes = new Uint8Array([21, 22, 23, 24]);
    const backupBytes = createArshbak(
      payloadFor(
        [
          // Same id as pre-existing clip but with different bytes in backup.
          clipMeta(existing.id, new Uint8Array([99, 98, 97]), { direction: 'received' }),
          clipMeta(newId, newBytes, { direction: 'received' }),
        ],
        new Map([
          [existing.id, new Uint8Array([99, 98, 97])],
          [newId, newBytes],
        ])
      ),
      PASSWORD,
      { iterations: 310_000 }
    );

    await restoreFromArshbak(fs, phone.api, backupBytes, PASSWORD);
    expect(await fs.list('restore_staging')).toHaveLength(0);
    expect(Array.from(await fs.readBytes('vault', `${existing.id}.m4a`))).toEqual(
      Array.from(existingBytes)
    );
    // INSERT OR IGNORE kept the original metadata for the pre-existing row.
    expect((await phone.api.getClipById(existing.id))?.direction).toBe('sent');
    const restored = await phone.api.getClipById(newId);
    expect(restored?.direction).toBe('received');
    expect(restored?.audio_state).toBe('present');
    expect(Array.from(await fs.readBytes('vault', `${newId}.m4a`))).toEqual(Array.from(newBytes));
  });
});

describe('AH: orphaned Vault file recovery', () => {
  test('cold start quarantines valid orphan and MANIFEST_SYNC metadata relinks it', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const orphanId = randomUuidV4();
    const bytes = new Uint8Array([31, 32, 33, 34, 35]);
    await fs.writeBytes('vault', `${orphanId}.m4a`, bytes);

    const engine = new TransferEngine(phone.transferDb, fs);
    const deps: LifecycleDeps = {
      fs,
      transfer: engine,
      manifest: { cancelAll: jest.fn() } as unknown as ManifestSyncService,
      closeTransport: jest.fn(),
      releaseWakeLock: jest.fn(),
      runRestoreJournalRecoveryHook: async () => {
        await recoverRestoreJournal(fs, phone.api);
      },
      getAllClipIdsAndPresentState: () => phone.api.getAllClipIdsAndPresentState(),
      isTombstoned: (id) => phone.api.isTombstoned(id),
      markClipAudioMissing: (id) => phone.api.markClipAudioMissing(id),
      pruneSeenNoncesAndResumeSagas: async () => undefined,
      resetSendingToQueued: () => phone.api.resetSendingToQueued(),
    };
    await runColdStartRecovery(deps);

    expect(await fs.exists('vault', `${orphanId}.m4a`)).toBe(false);
    expect(await fs.exists('quarantine', `${orphanId}.m4a`)).toBe(true);

    const relinked = await relinkQuarantinedMatches(fs, [
      { id: orphanId, fileSizeBytes: bytes.byteLength, checksumSha256: sha256Hex(bytes) },
    ]);
    expect(relinked).toEqual([orphanId]);
    expect(await fs.exists('vault', `${orphanId}.m4a`)).toBe(true);
    expect(await fs.exists('quarantine', `${orphanId}.m4a`)).toBe(false);
  });

  test('reclaim marks SQLite reclaimed even if file deletion fails', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const seeded = await seedSentClip(phone, fs);
    const failingFs = {
      ...fs,
      deleteIfExists: async () => {
        throw new Error('EIO');
      },
    };
    const count = await phone.api.reclaimClipsOlderThan(Date.now() + 1_000, failingFs);
    expect(count).toBe(1);
    const row = await phone.api.getClipById(seeded.id);
    expect(row?.audio_state).toBe('reclaimed');
    expect(row?.local_uri).toBeNull();
  });

  test('sidecar metadata recovery works when clips.json/tombstones.json live outside journal.json', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const newId = randomUuidV4();
    const newBytes = new Uint8Array([7, 8, 9, 10]);
    const meta = clipMeta(newId, newBytes);

    await fs.writeBytes('vault', `${newId}.m4a`, newBytes);
    await fs.writeBytes(
      'restore_staging',
      'clips.json',
      new TextEncoder().encode(JSON.stringify([meta]))
    );
    await fs.writeBytes('restore_staging', 'tombstones.json', new TextEncoder().encode('[]'));
    await writeJournal(fs, {
      version: 1,
      stage: 'files_copied',
      createdAt: Date.now(),
      preExistingVaultIds: [],
      extractedIds: [newId],
      copiedUncommittedIds: [newId],
    });

    const outcome = await recoverRestoreJournal(fs, phone.api);
    expect(outcome.stage).toBe('db_committed');
    expect((await phone.api.getClipById(newId))?.audio_state).toBe('present');
    expect(await fs.list('restore_staging')).toHaveLength(0);
  });

  test('upsertCoupleProfile resets partner_safety_confirmed on re-pair', async () => {
    const phone = await makePhone('Phone');
    await phone.api.upsertCoupleProfile({
      myName: 'A',
      partnerName: 'Old',
      partnerDeviceId: randomUuidV4(),
      pairingVersion: 1,
      verificationState: 'unverified',
    });
    await phone.api.applyPartnerSafetyConfirm();
    expect((await phone.api.getCoupleProfile())?.partner_safety_confirmed).toBe(1);

    await phone.api.upsertCoupleProfile({
      myName: 'A',
      partnerName: 'New',
      partnerDeviceId: randomUuidV4(),
      pairingVersion: 2,
      verificationState: 'unverified',
    });
    expect((await phone.api.getCoupleProfile())?.partner_safety_confirmed).toBe(0);
    expect(await phone.api.markLocalCodesConfirmed()).toBe('local_confirmed');
  });
});

describe('Phase 2 backup compatibility', () => {
  test('restores mood/time/lock fields and defaults them for older backups', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const newId = randomUuidV4();
    const newBytes = new Uint8Array([41, 42, 43, 44]);
    const oldId = randomUuidV4();
    const oldBytes = new Uint8Array([51, 52, 53, 54]);
    const backupBytes = createArshbak(
      payloadFor(
        [
          clipMeta(newId, newBytes, {
            mood_tag: 'GOODNIGHT',
            time_of_day_tag: 'Late Night',
            is_clip_locked: 1,
          }),
          clipMeta(oldId, oldBytes),
        ],
        new Map([
          [newId, newBytes],
          [oldId, oldBytes],
        ])
      ),
      PASSWORD,
      { iterations: 310_000 }
    );

    await restoreFromArshbak(fs, phone.api, backupBytes, PASSWORD);
    const fresh = await phone.api.getClipById(newId);
    expect(fresh).toMatchObject({
      mood_tag: 'GOODNIGHT',
      time_of_day_tag: 'Late Night',
      is_clip_locked: 1,
    });
    const legacy = await phone.api.getClipById(oldId);
    expect(legacy).toMatchObject({
      mood_tag: 'BIG_KISS',
      time_of_day_tag: 'Evening',
      is_clip_locked: 0,
    });
  });
});
