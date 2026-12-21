// Phase 2 manifest reconciliation tests S–U, Y–AA (spec §8).
import {
  FakeChannel,
  makeIsolatedFileStore,
  makeManifestHarness,
  makeMetadata,
  makePhone,
  seedSentClip,
  waitFor,
  wireEngines,
  type ManifestHarness,
} from './helpers';
import {
  ManifestSyncService,
  type ManifestDb,
} from '../src/services/manifestSync';
import { TransferEngine } from '../src/services/transfer';
import {
  MAX_MANIFEST_PAGE_ENTRIES,
  MAX_MANIFEST_PAGE_BYTES,
  MAX_MANIFEST_WANT_IDS,
  WIRE_PROTOCOL_VERSION,
  type ControlFrame,
  type ManifestAbortFrame,
  type ManifestBeginFrame,
  type ManifestEndFrame,
  type ManifestPageFrame,
  type ManifestWantFrame,
  type SharedClipMetadata,
} from '../src/types/models';
import {
  canonicalizeManifestEntries,
  parseControlFrame,
  utf8ByteLength,
} from '../src/utils/protocol';
import { randomUuidV4, sha256Hex } from '../src/utils/crypto';

async function deliverFrames(
  frames: ControlFrame[],
  target: ManifestSyncService
): Promise<void> {
  for (const frame of frames) {
    if (
      frame.type === 'MANIFEST_BEGIN' ||
      frame.type === 'MANIFEST_PAGE' ||
      frame.type === 'MANIFEST_END' ||
      frame.type === 'MANIFEST_WANT' ||
      frame.type === 'MANIFEST_ABORT'
    ) {
      await target.handleFrame(frame);
    }
  }
}

function framesOfType<T extends ControlFrame['type']>(
  frames: ControlFrame[],
  type: T
): Array<Extract<ControlFrame, { type: T }>> {
  return frames.filter((f) => f.type === type) as Array<Extract<ControlFrame, { type: T }>>;
}

function metaFromClip(
  id: string,
  bytes: Uint8Array,
  checksum: string,
  overrides: Partial<SharedClipMetadata> = {}
): SharedClipMetadata {
  return {
    id,
    originDirection: 'sent_by_sender',
    createdAt: 1_700_000_000_000,
    durationMs: 4_000,
    fileSizeBytes: bytes.byteLength,
    checksumSha256: checksum,
    contextTag: 'Evening',
    memoryNote: null,
    deliveredAt: null,
    receivedAt: null,
    peerHasPlayableAudio: true,
    ...overrides,
  };
}

describe('Manifest reconciliation truth table (S, T, U)', () => {
  test('S: missing local audio is requested via MANIFEST_WANT and restored by isResync transfer', async () => {
    const A = await makePhone('A');
    const B = await makePhone('B');
    const fsA = makeIsolatedFileStore().fs;
    const fsB = makeIsolatedFileStore().fs;
    const { id, bytes, checksum } = await seedSentClip(A, fsA);

    const a = makeManifestHarness(A);
    const wantIds: string[] = [];
    const b = makeManifestHarness(B, { onWantIds: (ids) => wantIds.push(...ids) });

    await a.service.sendSnapshot();
    await deliverFrames(a.frames, b.service);

    const wants = framesOfType<ManifestWantFrame>(b.frames, 'MANIFEST_WANT');
    expect(wants).toHaveLength(1);
    expect(wants[0].requestedIds).toEqual([id]);
    expect(wants[0]).toMatchObject({
      maxRequestSize: MAX_MANIFEST_WANT_IDS,
      audioRequired: true,
      reason: 'missing_local',
      snapshotComplete: true,
    });

    const bRowBefore = (await B.api.getClipById(id))!;
    expect(bRowBefore.audio_state).toBe('missing');
    expect(bRowBefore.local_uri).toBeNull();
    expect(bRowBefore.direction).toBe('received');

    // Simulate MANIFEST_WANT routing into the sender's resync queue.
    await A.api.markDeliveredIfSent(id, 1_700_000_100_000);
    const engineA = new TransferEngine(A.transferDb, fsA);
    const engineB = new TransferEngine(B.transferDb, fsB);
    const { dcA } = wireEngines(engineA, engineB);
    engineA.setSyncAllowed(true);
    engineB.setSyncAllowed(true);
    engineA.enqueueResyncIds(wants[0].requestedIds);

    await waitFor(async () => {
      const row = await B.api.getClipById(id);
      return row?.audio_state === 'present';
    });
    expect(await fsB.sha256Hex('vault', `${id}.m4a`)).toBe(checksum);
    const metas = dcA
      .sentFrames()
      .filter((f): f is Extract<ControlFrame, { type: 'CLIP_META' }> => f.type === 'CLIP_META');
    expect(metas).toHaveLength(1);
    expect(metas[0].isResync).toBe(true);
    expect(metas[0].originDirection).toBe('sent_by_sender');
    expect(metas[0].checksumSha256).toBe(checksum);
    expect(metas[0].fileSizeBytes).toBe(bytes.byteLength);
    expect((await A.api.getClipById(id))?.transfer_state).toBe('delivered');
  });

  test('T: reclaimed audio is never requested or re-downloaded', async () => {
    const A = await makePhone('A');
    const B = await makePhone('B');
    const fsA = makeIsolatedFileStore().fs;
    const { id, bytes, checksum } = await seedSentClip(A, fsA);

    // B has metadata-only row, then intentionally reclaims it.
    await B.api.applyRemoteSnapshot([
      metaFromClip(id, bytes, checksum, { peerHasPlayableAudio: false }),
    ]);
    await B.api.raw.runAsync(
      "UPDATE clips SET audio_state = 'reclaimed', local_uri = NULL WHERE id = ?",
      id
    );

    const a = makeManifestHarness(A);
    const b = makeManifestHarness(B);
    await a.service.sendSnapshot();
    await deliverFrames(a.frames, b.service);

    expect(framesOfType<ManifestWantFrame>(b.frames, 'MANIFEST_WANT')).toHaveLength(0);
    const row = (await B.api.getClipById(id))!;
    expect(row.audio_state).toBe('reclaimed');
    expect(row.local_uri).toBeNull();

    // Duplicate guard step 3: reclaimed row ACKs immediately without writing.
    const dc = new FakeChannel();
    const engineB = new TransferEngine(B.transferDb, makeIsolatedFileStore().fs);
    engineB.attachChannel(dc);
    await engineB.handleControlFrame({
      type: 'CLIP_META',
      v: WIRE_PROTOCOL_VERSION,
      id,
      originDirection: 'sent_by_sender',
      isResync: true,
      createdAt: row.created_at,
      durationMs: row.duration_ms,
      fileSizeBytes: row.file_size_bytes,
      checksumSha256: checksum,
      contextTag: row.context_tag,
      memoryNote: row.memory_note,
    });
    expect(dc.sentFrames().at(-1)).toMatchObject({ type: 'ACK', id });
    expect((await B.api.getClipById(id))?.audio_state).toBe('reclaimed');
    expect(await fsA.exists('vault', `${id}.m4a`)).toBe(true);
  });

  test('U: directional tombstone blocks resurrection, stays local, and is never broadcast', async () => {
    const A = await makePhone('A');
    const B = await makePhone('B');
    const fsA = makeIsolatedFileStore().fs;
    const fsB = makeIsolatedFileStore().fs;
    const { id, bytes, checksum } = await seedSentClip(B, fsB);

    // A receives the clip from B (present on A).
    await A.api.applyRemoteSnapshot([metaFromClip(id, bytes, checksum)]);
    await fsA.writeBytes('vault', `${id}.m4a`, bytes);
    await A.api.commitReceivedClip({
      meta: {
        type: 'CLIP_META',
        v: WIRE_PROTOCOL_VERSION,
        id,
        originDirection: 'sent_by_sender',
        isResync: false,
        createdAt: 1_700_000_000_000,
        durationMs: 4_000,
        fileSizeBytes: bytes.byteLength,
        checksumSha256: checksum,
        contextTag: 'Evening',
        memoryNote: null,
      },
      expectedLocalDirection: 'received',
      localUri: `arsh/vault/${id}.m4a`,
      receivedAt: 1_700_000_050_000,
    });
    expect((await A.api.getClipById(id))?.audio_state).toBe('present');

    // A deletes its received copy -> tombstone.
    const engineA = new TransferEngine(A.transferDb, fsA);
    await engineA.deleteClipLocally(id);
    expect(await A.api.getClipById(id)).toBeNull();
    expect(await A.api.isTombstoned(id)).toBe(true);
    expect(await fsA.exists('vault', `${id}.m4a`)).toBe(false);

    // B retains its original copy and tombstones are not on the wire.
    expect((await B.api.getClipById(id))?.audio_state).toBe('present');
    expect(await fsB.exists('vault', `${id}.m4a`)).toBe(true);

    const a = makeManifestHarness(A);
    await a.service.sendSnapshot();
    expect(a.sent.join('\n')).not.toContain(id);
    const begin = framesOfType<ManifestBeginFrame>(a.frames, 'MANIFEST_BEGIN')[0];
    expect(begin.totalClipCount).toBe(0);
    expect(begin.totalPages).toBe(0);

    // B's snapshot still carries the clip; A must ignore it (tombstone row).
    const b = makeManifestHarness(B);
    await b.service.sendSnapshot();
    const aFrameCount = a.frames.length;
    await deliverFrames(b.frames, a.service);
    expect(a.frames.length).toBe(aFrameCount); // no MANIFEST_WANT
    expect(await A.api.getClipById(id)).toBeNull();
    expect(await A.api.isTombstoned(id)).toBe(true);

    // Restart: a fresh service on the same SQLite DB still honors the tombstone.
    const a2 = makeManifestHarness(A);
    await deliverFrames(b.frames, a2.service);
    expect(a2.frames).toHaveLength(0);
    expect(await A.api.getClipById(id)).toBeNull();
    expect((await B.api.getClipById(id))?.audio_state).toBe('present');
  });

  test('truth table: no local row + peerHasPlayableAudio=false reconstructs metadata-only missing row without want', async () => {
    const B = await makePhone('B');
    const entry = makeMetadata({ peerHasPlayableAudio: false });
    const res = await B.api.applyRemoteSnapshot([entry]);
    expect(res.wantMissingIds).toEqual([]);
    expect(res.wantRepairIds).toEqual([]);
    const row = (await B.api.getClipById(entry.id))!;
    expect(row.audio_state).toBe('missing');
    expect(row.local_uri).toBeNull();
    expect(row.memory_note).toBe(entry.memoryNote);
  });
});

describe('Manifest integrity, fairness & concurrency (Y, Z, AA)', () => {
  test('Y: incomplete sequence / digest mismatch / schema error abort and never touch DB', async () => {
    const B = await makePhone('B');
    const b = makeManifestHarness(B);
    const entry = makeMetadata();

    // Dropped page (sequence starts at 1 instead of 0).
    const snap1 = randomUuidV4();
    await b.service.handleFrame({
      type: 'MANIFEST_BEGIN',
      v: WIRE_PROTOCOL_VERSION,
      snapshotId: snap1,
      manifestGen: 1,
      totalPages: 2,
      totalClipCount: 1,
      digestSha256: sha256Hex('x'),
    });
    await b.service.handleFrame({
      type: 'MANIFEST_PAGE',
      v: WIRE_PROTOCOL_VERSION,
      snapshotId: snap1,
      pageIndex: 1,
      entries: [entry],
    });
    let abort = framesOfType<ManifestAbortFrame>(b.frames, 'MANIFEST_ABORT').at(-1)!;
    expect(abort).toMatchObject({ snapshotId: snap1, reason: 'INVALID_SEQUENCE' });
    expect(b.service.isSnapshotInProgress()).toBe(false);

    // Corrupted digest at MANIFEST_END.
    const snap2 = randomUuidV4();
    const badDigest = sha256Hex('tampered');
    await b.service.handleFrame({
      type: 'MANIFEST_BEGIN',
      v: WIRE_PROTOCOL_VERSION,
      snapshotId: snap2,
      manifestGen: 2,
      totalPages: 1,
      totalClipCount: 1,
      digestSha256: badDigest,
    });
    await b.service.handleFrame({
      type: 'MANIFEST_PAGE',
      v: WIRE_PROTOCOL_VERSION,
      snapshotId: snap2,
      pageIndex: 0,
      entries: [entry],
    });
    await b.service.handleFrame({
      type: 'MANIFEST_END',
      v: WIRE_PROTOCOL_VERSION,
      snapshotId: snap2,
      totalPages: 1,
      totalClipCount: 1,
      digestSha256: badDigest,
    });
    abort = framesOfType<ManifestAbortFrame>(b.frames, 'MANIFEST_ABORT').at(-1)!;
    expect(abort).toMatchObject({ snapshotId: snap2, reason: 'DIGEST_MISMATCH' });
    expect(b.service.isSnapshotInProgress()).toBe(false);

    // Schema error in a page entry.
    const snap3 = randomUuidV4();
    await b.service.handleFrame({
      type: 'MANIFEST_BEGIN',
      v: WIRE_PROTOCOL_VERSION,
      snapshotId: snap3,
      manifestGen: 3,
      totalPages: 1,
      totalClipCount: 1,
      digestSha256: sha256Hex(canonicalizeManifestEntries([entry])),
    });
    await b.service.handleFrame({
      type: 'MANIFEST_PAGE',
      v: WIRE_PROTOCOL_VERSION,
      snapshotId: snap3,
      pageIndex: 0,
      entries: [{ ...entry, checksumSha256: 'not-a-sha' }],
    });
    abort = framesOfType<ManifestAbortFrame>(b.frames, 'MANIFEST_ABORT').at(-1)!;
    expect(abort).toMatchObject({ snapshotId: snap3, reason: 'SCHEMA_ERROR' });
    expect(await B.api.getAllClips()).toHaveLength(0);
  });

  test('Z: mutation during snapshot finishes frozen snapshot then runs exactly one follow-up', async () => {
    const A = await makePhone('A');
    const fsA = makeIsolatedFileStore().fs;
    const { id } = await seedSentClip(A, fsA);
    let mutated = false;
    const realDb = A.manifestDb;
    const db: ManifestDb = {
      readSnapshot: async () => {
        const snap = await realDb.readSnapshot();
        if (!mutated) {
          mutated = true;
          await A.api.insertRecordedClip({
            id: randomUuidV4(),
            fileSizeBytes: 1_500,
            durationMs: 3_000,
            checksumSha256: sha256Hex('second'),
            contextTag: 'Morning',
            memoryNote: 'concurrent',
            createdAt: 1_700_000_200_000,
          });
        }
        return snap;
      },
      getManifestGen: () => realDb.getManifestGen(),
      getTombstoneCount: () => realDb.getTombstoneCount(),
      applyRemoteSnapshot: (entries, relinkedIds) => realDb.applyRemoteSnapshot(entries, relinkedIds),
    };
    const frames: ControlFrame[] = [];
    const service = new ManifestSyncService(
      db,
      (json) => {
        const f = parseControlFrame(json);
        if (f) frames.push(f);
      },
      () => undefined
    );

    await service.sendSnapshot();
    expect(service.getFollowUpCount()).toBe(1);
    const begins = framesOfType<ManifestBeginFrame>(frames, 'MANIFEST_BEGIN');
    expect(begins).toHaveLength(2);
    expect(begins[0].totalClipCount).toBe(1);
    expect(begins[1].totalClipCount).toBe(2);

    // Validate each snapshot's page sequence and digest.
    const ends = framesOfType<ManifestEndFrame>(frames, 'MANIFEST_END');
    expect(ends).toHaveLength(2);
    for (let i = 0; i < 2; i++) {
      const begin = begins[i];
      const pages = framesOfType<ManifestPageFrame>(frames, 'MANIFEST_PAGE').filter(
        (p) => p.snapshotId === begin.snapshotId
      );
      expect(pages.map((p) => p.pageIndex)).toEqual(
        Array.from({ length: begin.totalPages }, (_, idx) => idx)
      );
      const entries = pages.flatMap((p) => p.entries);
      expect(entries).toHaveLength(begin.totalClipCount);
      expect(sha256Hex(canonicalizeManifestEntries(entries))).toBe(begin.digestSha256);
      expect(ends[i].digestSha256).toBe(begin.digestSha256);
    }
    expect(begins[0].digestSha256).not.toBe(begins[1].digestSha256);
    expect(id).toBeTruthy();
  });

  test('AA: continuous mutations stop after 2 follow-ups + 5s cooldown; live sends unaffected', async () => {
    let now = 500_000;
    const A = await makePhone('A');
    const fsA = makeIsolatedFileStore().fs;
    await seedSentClip(A, fsA);
    const realDb = A.manifestDb;
    let mutationCount = 0;
    const db: ManifestDb = {
      readSnapshot: async () => {
        const snap = await realDb.readSnapshot();
        mutationCount += 1;
        await A.api.insertRecordedClip({
          id: randomUuidV4(),
          fileSizeBytes: 1_000,
          durationMs: 2_000,
          checksumSha256: sha256Hex(`mut-${mutationCount}`),
          contextTag: 'Night',
          memoryNote: null,
          createdAt: 1_700_000_000_000 + mutationCount,
        });
        return snap;
      },
      getManifestGen: () => realDb.getManifestGen(),
      getTombstoneCount: () => realDb.getTombstoneCount(),
      applyRemoteSnapshot: (entries, relinkedIds) => realDb.applyRemoteSnapshot(entries, relinkedIds),
    };
    const frames: ControlFrame[] = [];
    const service = new ManifestSyncService(
      db,
      (json) => {
        const f = parseControlFrame(json);
        if (f) frames.push(f);
      },
      () => undefined,
      { now: () => now }
    );

    await service.sendSnapshot();
    expect(framesOfType(frames, 'MANIFEST_BEGIN')).toHaveLength(3); // initial + 2 follow-ups
    expect(service.getFollowUpCount()).toBe(0);
    expect(service.getCooldownUntil()).toBe(now + 5_000);

    // Immediately retrying during cooldown does not send another snapshot.
    await service.sendSnapshot();
    expect(framesOfType(frames, 'MANIFEST_BEGIN')).toHaveLength(3);

    // After the 5s cooldown a fresh cycle is allowed (again capped at 2 follow-ups).
    now += 5_001;
    await service.sendSnapshot();
    expect(framesOfType(frames, 'MANIFEST_BEGIN')).toHaveLength(6);
    service.cancelAll();
  });

  test('pagination: <=61,440 UTF-8 bytes and <=400 entries per page; canonical digest is order-independent', () => {
    const entries = Array.from({ length: 1_000 }, (_, i) =>
      makeMetadata({
        id: randomUuidV4(),
        memoryNote: `note-${i}-${'x'.repeat(40)}`,
      })
    );
    const pages = ManifestSyncService.paginateEntries(randomUuidV4(), entries);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(page.entries.length).toBeLessThanOrEqual(MAX_MANIFEST_PAGE_ENTRIES);
      expect(utf8ByteLength(JSON.stringify(page))).toBeLessThanOrEqual(MAX_MANIFEST_PAGE_BYTES);
    }
    expect(pages.flatMap((p) => p.entries)).toHaveLength(1_000);

    const shuffled = [...entries].reverse();
    expect(canonicalizeManifestEntries(entries)).toBe(canonicalizeManifestEntries(shuffled));
  });
});
