// Phase 2 transfer protocol tests L–V (spec §7, §9).
import {
  FakeChannel,
  makeIsolatedFileStore,
  makePhone,
  makeTransferDispatcher,
  seedSentClip,
  sleep,
  waitFor,
  wireEngines,
} from './helpers';
import { TransferEngine, RETRYABLE_NACKS } from '../src/services/transfer';
import {
  MAX_AUDIO_CHUNK_BYTES,
  MAX_AUDIO_FILE_BYTES,
  RETRY_BACKOFF_MS,
  WIRE_PROTOCOL_VERSION,
  type ClipMetaFrame,
} from '../src/types/models';
import { encodeBinaryAudioFrame, parseControlFrame, decodeBinaryAudioFrame } from '../src/utils/protocol';
import { randomUuidV4, sha256Hex } from '../src/utils/crypto';

const bytesOf = (n: number, seed = 1) =>
  new Uint8Array(n).map((_, i) => (i * 31 + seed) % 251);

function validMeta(id: string, bytes: Uint8Array, overrides: Partial<ClipMetaFrame> = {}): ClipMetaFrame {
  return {
    type: 'CLIP_META',
    v: WIRE_PROTOCOL_VERSION,
    id,
    originDirection: 'sent_by_sender',
    isResync: false,
    createdAt: 1_700_000_000_000,
    durationMs: 4_000,
    fileSizeBytes: bytes.byteLength,
    checksumSha256: sha256Hex(bytes),
    contextTag: 'Evening',
    memoryNote: null,
    ...overrides,
  };
}

describe('Phase 2 binary + meta validation (L, M, N, O, P)', () => {
  test('L: binary frames <38B or >16,421B get NACK(INVALID_FRAME), no file', async () => {
    const phone = await makePhone('Receiver');
    const { fs } = makeIsolatedFileStore();
    const dc = new FakeChannel();
    const engine = new TransferEngine(phone.transferDb, fs);
    engine.attachChannel(dc);

    await engine.handleBinaryFrame(new Uint8Array(37));
    await engine.handleBinaryFrame(new Uint8Array(16_422));

    const nacks = dc.sentFrames().filter((f) => f.type === 'NACK');
    expect(nacks).toHaveLength(2);
    for (const n of nacks) {
      expect(n).toMatchObject({ type: 'NACK', id: null, reason: 'INVALID_FRAME' });
    }
    expect(await fs.list('tmp/transfers')).toHaveLength(0);
    expect(await fs.list('vault')).toHaveLength(0);
  });

  test('M: path traversal / non-UUIDv4 ids rejected with INVALID_FRAME, no file', async () => {
    const phone = await makePhone('Receiver');
    const { fs } = makeIsolatedFileStore();
    const dc = new FakeChannel();
    const engine = new TransferEngine(phone.transferDb, fs);
    engine.attachChannel(dc);

    await engine.handleControlFrame(
      validMeta('../evil', bytesOf(10)) as never
    );
    // Invalid binary UUID in a valid-length frame.
    const bad = new Uint8Array(38);
    bad[0] = 1;
    bad.set(new TextEncoder().encode('../evil'.padEnd(36, 'a')), 1);
    bad[37] = 9;
    await engine.handleBinaryFrame(bad);

    const nacks = dc.sentFrames().filter((f) => f.type === 'NACK');
    expect(nacks.length).toBeGreaterThanOrEqual(2);
    for (const n of nacks) {
      expect(n).toMatchObject({ type: 'NACK', reason: 'INVALID_FRAME' });
    }
    expect(await fs.list('tmp/transfers')).toHaveLength(0);
    expect(await fs.list('vault')).toHaveLength(0);
    expect(engine.isInboundBusy()).toBe(false);
  });

  test('N: unexpected chunks (wrong id or no active meta) get NACK(UNEXPECTED_CHUNK) and abort', async () => {
    const phone = await makePhone('Receiver');
    const { fs } = makeIsolatedFileStore();
    const dc = new FakeChannel();
    const engine = new TransferEngine(phone.transferDb, fs);
    engine.attachChannel(dc);

    const id1 = randomUuidV4();
    const id2 = randomUuidV4();
    await engine.handleBinaryFrame(encodeBinaryAudioFrame(id1, bytesOf(4)));
    expect(dc.sentFrames().at(-1)).toMatchObject({
      type: 'NACK',
      id: id1,
      reason: 'UNEXPECTED_CHUNK',
    });

    const data = bytesOf(10);
    await engine.handleControlFrame(validMeta(id1, data));
    expect(engine.isInboundBusy()).toBe(true);
    await engine.handleBinaryFrame(encodeBinaryAudioFrame(id2, bytesOf(4)));
    expect(dc.sentFrames().at(-1)).toMatchObject({
      type: 'NACK',
      id: id2,
      reason: 'UNEXPECTED_CHUNK',
    });
    expect(engine.isInboundBusy()).toBe(false);
    expect(await fs.list('tmp/transfers')).toHaveLength(0);
  });

  test('O: fewer bytes -> SIZE_MISMATCH, more bytes -> SIZE_EXCEEDED, tmp wiped', async () => {
    const phone = await makePhone('Receiver');
    const { fs } = makeIsolatedFileStore();
    const dc = new FakeChannel();
    const engine = new TransferEngine(phone.transferDb, fs);
    engine.attachChannel(dc);

    const data = bytesOf(100);
    const idShort = randomUuidV4();
    await engine.handleControlFrame(validMeta(idShort, data));
    await engine.handleBinaryFrame(encodeBinaryAudioFrame(idShort, data.subarray(0, 50)));
    await engine.handleControlFrame({
      type: 'CLIP_END',
      v: WIRE_PROTOCOL_VERSION,
      id: idShort,
      totalBytes: 100,
      checksumSha256: sha256Hex(data),
    });
    expect(dc.sentFrames().at(-1)).toMatchObject({
      type: 'NACK',
      id: idShort,
      reason: 'SIZE_MISMATCH',
    });
    expect(engine.isInboundBusy()).toBe(false);

    const data10 = bytesOf(10);
    const idOver = randomUuidV4();
    await engine.handleControlFrame(validMeta(idOver, data10));
    await engine.handleBinaryFrame(encodeBinaryAudioFrame(idOver, bytesOf(20)));
    expect(dc.sentFrames().at(-1)).toMatchObject({
      type: 'NACK',
      id: idOver,
      reason: 'SIZE_EXCEEDED',
    });
    expect(engine.isInboundBusy()).toBe(false);
    expect(await fs.list('tmp/transfers')).toHaveLength(0);
    expect(await fs.list('vault')).toHaveLength(0);
    expect(await phone.api.getAllClips()).toHaveLength(0);
  });

  test('P: flipped byte -> CHECKSUM_MISMATCH, no .part/commit, sender backs off 5s', async () => {
    // Direct receiver check.
    {
      const phone = await makePhone('Receiver');
      const { fs } = makeIsolatedFileStore();
      const dc = new FakeChannel();
      const engine = new TransferEngine(phone.transferDb, fs);
      engine.attachChannel(dc);
      const data = bytesOf(500);
      const id = randomUuidV4();
      const wrong = sha256Hex('not-the-audio');
      await engine.handleControlFrame(validMeta(id, data, { checksumSha256: wrong }));
      await engine.handleBinaryFrame(encodeBinaryAudioFrame(id, data));
      await engine.handleControlFrame({
        type: 'CLIP_END',
        v: WIRE_PROTOCOL_VERSION,
        id,
        totalBytes: 500,
        checksumSha256: wrong,
      });
      expect(dc.sentFrames().at(-1)).toMatchObject({
        type: 'NACK',
        id,
        reason: 'CHECKSUM_MISMATCH',
      });
      expect(await fs.list('tmp/transfers')).toHaveLength(0);
      expect(await fs.list('vault')).toHaveLength(0);
      expect(await phone.api.getClipById(id)).toBeNull();
    }

    // End-to-end sender retry on CHECKSUM_MISMATCH.
    {
      const now = 100_000;
      const sender = await makePhone('Sender');
      const receiver = await makePhone('Receiver');
      const fsA = makeIsolatedFileStore().fs;
      const fsB = makeIsolatedFileStore().fs;
      const { id, bytes } = await seedSentClip(sender, fsA);
      const engineA = new TransferEngine(sender.transferDb, fsA, { now: () => now });
      const engineB = new TransferEngine(receiver.transferDb, fsB, { now: () => now });
      const { dcA, dcB } = wireEngines(engineA, engineB);

      // Flip one byte in transit on the first binary chunk.
      let flipped = false;
      const originalOnSend = dcA.onSend!;
      dcA.onSend = (data) => {
        if (typeof data !== 'string' && !flipped) {
          flipped = true;
          data[data.byteLength - 1] ^= 0xff;
        }
        originalOnSend(data);
      };
      expect(dcB.readyState).toBe('open');

      engineA.setSyncAllowed(true);
      engineB.setSyncAllowed(true);
      await engineA.pumpOutbound();

      await waitFor(async () => {
        const row = await sender.api.getClipById(id);
        return row?.transfer_state === 'queued' && row.last_error === 'CHECKSUM_MISMATCH';
      });
      const row = (await sender.api.getClipById(id))!;
      expect(row.attempt_count).toBe(1);
      expect(row.next_retry_at).toBe(now + RETRY_BACKOFF_MS[0]);
      expect(bytes.byteLength).toBeLessThanOrEqual(MAX_AUDIO_FILE_BYTES);
      expect(flipped).toBe(true);
    }
  });
});

describe('Phase 2 duplicate guard + repair (Q, R)', () => {
  test('Q: dropped ACK -> sender times out, resends, receiver verifies disk+SHA and ACKs; one row', async () => {
    let now = 2_000_000;
    const sender = await makePhone('Sender');
    const receiver = await makePhone('Receiver');
    const fsA = makeIsolatedFileStore().fs;
    const fsB = makeIsolatedFileStore().fs;
    const { id, checksum } = await seedSentClip(sender, fsA);

    const engineA = new TransferEngine(sender.transferDb, fsA, {
      now: () => now,
      ackTimeoutMs: 80,
    });
    const engineB = new TransferEngine(receiver.transferDb, fsB, { now: () => now });

    const dcA = new FakeChannel();
    const dcB = new FakeChannel();
    const toB = makeTransferDispatcher(engineB);
    const toA = makeTransferDispatcher(engineA);
    dcA.onSend = (data) => toB(data);
    let dropFirstAck = true;
    dcB.onSend = (data) => {
      if (typeof data === 'string') {
        const frame = parseControlFrame(data);
        if (frame?.type === 'ACK' && dropFirstAck) {
          dropFirstAck = false;
          return; // simulate lost ACK on the wire
        }
      }
      toA(data);
    };
    engineA.attachChannel(dcA);
    engineB.attachChannel(dcB);

    engineA.setSyncAllowed(true);
    engineB.setSyncAllowed(true);
    await engineA.pumpOutbound();

    await waitFor(async () => {
      const row = await sender.api.getClipById(id);
      return row?.transfer_state === 'queued' && row.last_error === 'ACK_TIMEOUT';
    });
    const timedOut = (await sender.api.getClipById(id))!;
    expect(timedOut.next_retry_at).toBe(now + RETRY_BACKOFF_MS[0]);
    expect(await receiver.api.getClipById(id)).not.toBeNull();

    now += RETRY_BACKOFF_MS[0] + 1;
    await engineA.pumpOutbound();

    await waitFor(async () => {
      const row = await sender.api.getClipById(id);
      return row?.transfer_state === 'delivered';
    });
    const delivered = (await sender.api.getClipById(id))!;
    expect(delivered.delivered_at).toBe(now);
    expect(await receiver.api.getAllClips()).toHaveLength(1);
    expect(await fsB.sha256Hex('vault', `${id}.m4a`)).toBe(checksum);
    expect(await fsA.exists('vault', `${id}.m4a`)).toBe(true); // sender retains copy
    expect(await fsB.list('tmp/transfers')).toHaveLength(0);
  });

  test('R: corrupted existing audio is repaired on resend while preserving favorite + play count', async () => {
    let now = 3_000_000;
    const sender = await makePhone('Sender');
    const receiver = await makePhone('Receiver');
    const fsA = makeIsolatedFileStore().fs;
    const fsB = makeIsolatedFileStore().fs;
    const { id, checksum } = await seedSentClip(sender, fsA);

    // Receiver has a 'present' row with a corrupted file, plus personal metadata.
    const corrupt = new Uint8Array([1, 2, 3, 4]);
    await fsB.writeBytes('vault', `${id}.m4a`, corrupt);
    await receiver.api.commitReceivedClip({
      meta: {
        type: 'CLIP_META',
        v: WIRE_PROTOCOL_VERSION,
        id,
        originDirection: 'sent_by_sender',
        isResync: false,
        createdAt: 1_700_000_000_000,
        durationMs: 4_000,
        fileSizeBytes: 2_000,
        checksumSha256: checksum,
        contextTag: 'Evening',
        memoryNote: null,
      },
      expectedLocalDirection: 'received',
      localUri: `arsh/vault/${id}.m4a`,
      receivedAt: now - 10_000,
    });
    await receiver.api.setFavorite(id, true);
    await receiver.api.recordPlayed(id, now - 9_000);
    await receiver.api.recordPlayed(id, now - 8_000);

    const engineA = new TransferEngine(sender.transferDb, fsA, { now: () => now });
    const engineB = new TransferEngine(receiver.transferDb, fsB, { now: () => now });
    wireEngines(engineA, engineB);
    engineA.setSyncAllowed(true);
    engineB.setSyncAllowed(true);
    await engineA.pumpOutbound();

    await waitFor(async () => {
      const row = await sender.api.getClipById(id);
      return row?.transfer_state === 'delivered';
    });
    const repaired = (await receiver.api.getClipById(id))!;
    expect(repaired.audio_state).toBe('present');
    expect(repaired.transfer_state).toBe('received');
    expect(repaired.is_favorite).toBe(1);
    expect(repaired.played_count).toBe(2);
    expect(await fsB.sha256Hex('vault', `${id}.m4a`)).toBe(checksum);
    expect(await fsB.list('tmp/transfers')).toHaveLength(0);
  });
});

describe('Phase 2 deletion + retry backoff (V, §7.3)', () => {
  test('V: deleting while transfer_state=sending emits CLIP_ABORT, tombstones row, releases mutex', async () => {
    const sender = await makePhone('Sender');
    const receiver = await makePhone('Receiver');
    const fsA = makeIsolatedFileStore().fs;
    const fsB = makeIsolatedFileStore().fs;
    const big = bytesOf(40_000, 7);
    const { id } = await seedSentClip(sender, fsA, { bytes: big });

    const engineA = new TransferEngine(sender.transferDb, fsA, { ackTimeoutMs: 500 });
    const engineB = new TransferEngine(receiver.transferDb, fsB);
    const { dcA } = wireEngines(engineA, engineB);

    // Pause sender on backpressure after CLIP_META, before any chunk.
    dcA.bufferedAmount = 200_000;
    engineA.setSyncAllowed(true);
    engineB.setSyncAllowed(true);
    const pump = engineA.pumpOutbound();

    await waitFor(() =>
      dcA.sentFrames().some((f) => f.type === 'CLIP_META' && f.id === id)
    );
    expect((await sender.api.getClipById(id))?.transfer_state).toBe('sending');
    expect(engineA.isOutboundBusy()).toBe(true);

    await engineA.deleteClipLocally(id);
    await pump;

    await waitFor(() => !engineA.isOutboundBusy());
    expect(await sender.api.getClipById(id)).toBeNull();
    expect(await sender.api.isTombstoned(id)).toBe(true);
    expect(await fsA.exists('vault', `${id}.m4a`)).toBe(false);
    const abort = dcA.sentFrames().find((f) => f.type === 'CLIP_ABORT');
    expect(abort).toMatchObject({ type: 'CLIP_ABORT', id, reason: 'USER_DELETED' });
    expect(dcA.sent.some((f) => typeof f !== 'string')).toBe(false);
    await sleep(20);
    expect(engineB.isInboundBusy()).toBe(false);
  });

  test('delete-for-both: online DELETE_CLIP removes peer file/row, tombstones both, and ACKs', async () => {
    const sender = await makePhone('Sender');
    const receiver = await makePhone('Receiver');
    const fsA = makeIsolatedFileStore().fs;
    const fsB = makeIsolatedFileStore().fs;
    const { id } = await seedSentClip(sender, fsA, { bytes: bytesOf(1_500, 3) });
    const now = 20_000;
    const engineA = new TransferEngine(sender.transferDb, fsA, { now: () => now });
    const engineB = new TransferEngine(receiver.transferDb, fsB, { now: () => now });
    const { dcA, dcB } = wireEngines(engineA, engineB);
    engineA.setSyncAllowed(true);
    engineB.setSyncAllowed(true);
    await engineA.pumpOutbound();
    await waitFor(async () => (await receiver.api.getClipById(id))?.audio_state === 'present');
    expect(await fsB.exists('vault', `${id}.m4a`)).toBe(true);

    await engineA.deleteClipLocally(id);
    await waitFor(async () => receiver.api.isTombstoned(id));

    expect(await sender.api.getClipById(id)).toBeNull();
    expect(await fsA.exists('vault', `${id}.m4a`)).toBe(false);
    expect(await sender.api.isTombstoned(id)).toBe(true);
    expect(await receiver.api.getClipById(id)).toBeNull();
    expect(await fsB.exists('vault', `${id}.m4a`)).toBe(false);
    expect(await receiver.api.isTombstoned(id)).toBe(true);
    expect(dcA.sentFrames().some((f) => f.type === 'DELETE_CLIP' && f.id === id)).toBe(true);
    expect(dcB.sentFrames().some((f) => f.type === 'ACK' && f.id === id)).toBe(true);
  });

  test('delete-for-both: offline Kiss tombstone flushes DELETE_CLIP on reconnect', async () => {
    const sender = await makePhone('Sender');
    const receiver = await makePhone('Receiver');
    const fsA = makeIsolatedFileStore().fs;
    const fsB = makeIsolatedFileStore().fs;
    const bytes = bytesOf(1_100, 4);
    const id = randomUuidV4();
    const checksum = sha256Hex(bytes);
    await fsA.writeBytes('vault', `${id}.m4a`, bytes);
    await sender.api.insertRecordedClip({
      id,
      fileSizeBytes: bytes.byteLength,
      durationMs: 4_000,
      checksumSha256: checksum,
      contextTag: 'Evening',
      memoryNote: null,
      createdAt: 1_700_000_000_000,
    });
    await fsB.writeBytes('vault', `${id}.m4a`, bytes);
    await receiver.api.commitReceivedClip({
      meta: validMeta(id, bytes),
      expectedLocalDirection: 'received',
      localUri: `arsh/vault/${id}.m4a`,
      receivedAt: 8_000,
    });
    const now = 30_000;
    const engineA = new TransferEngine(sender.transferDb, fsA, { now: () => now });
    const engineB = new TransferEngine(receiver.transferDb, fsB, { now: () => now });
    await engineA.deleteClipLocally(id);
    expect(await sender.api.isTombstoned(id)).toBe(true);
    expect((await receiver.api.getClipById(id))?.audio_state).toBe('present');

    const { dcA } = wireEngines(engineA, engineB);
    engineA.setSyncAllowed(true);
    engineB.setSyncAllowed(true);
    await waitFor(async () => receiver.api.isTombstoned(id));

    expect(await receiver.api.getClipById(id)).toBeNull();
    expect(await fsB.exists('vault', `${id}.m4a`)).toBe(false);
    expect(dcA.sentFrames().some((f) => f.type === 'DELETE_CLIP' && f.id === id)).toBe(true);
  });

  test('retry backoff 5s -> 15s -> 45s -> 120s -> failed on 5th attempt; STORAGE_FULL pauses 120s without consuming attempt', async () => {
    const phone = await makePhone('Sender');
    const fs = makeIsolatedFileStore().fs;
    const { id } = await seedSentClip(phone, fs);
    await phone.api.markSending(id);

    let now = 1_000_000;
    const expected = [5_000, 15_000, 45_000, 120_000];
    for (let i = 0; i < expected.length; i++) {
      await phone.api.scheduleRetryOrFail(id, 'CHECKSUM_MISMATCH', true, undefined, now);
      const row = (await phone.api.getClipById(id))!;
      expect(row.transfer_state).toBe('queued');
      expect(row.attempt_count).toBe(i + 1);
      expect(row.next_retry_at).toBe(now + expected[i]);
      now = row.next_retry_at!;
    }
    await phone.api.scheduleRetryOrFail(id, 'CHECKSUM_MISMATCH', true, undefined, now);
    const failed = (await phone.api.getClipById(id))!;
    expect(failed.transfer_state).toBe('failed');
    expect(failed.attempt_count).toBe(5);
    expect(failed.next_retry_at).toBeNull();

    // Non-retryable marks failed immediately.
    const second = await seedSentClip(phone, fs);
    await phone.api.scheduleRetryOrFail(second.id, 'ID_CONFLICT', false, undefined, now);
    expect((await phone.api.getClipById(second.id))?.transfer_state).toBe('failed');

    // STORAGE_FULL fixed pause does not consume an attempt.
    const third = await seedSentClip(phone, fs);
    await phone.api.markSending(third.id);
    await phone.api.scheduleRetryOrFail(third.id, 'STORAGE_FULL', true, 120_000, now);
    const paused = (await phone.api.getClipById(third.id))!;
    expect(paused.transfer_state).toBe('queued');
    expect(paused.attempt_count).toBe(0);
    expect(paused.next_retry_at).toBe(now + 120_000);

    expect(RETRYABLE_NACKS.has('CHECKSUM_MISMATCH')).toBe(true);
    expect(RETRYABLE_NACKS.has('SIZE_EXCEEDED')).toBe(false);
    expect(RETRYABLE_NACKS.has('ID_CONFLICT')).toBe(false);
    expect(MAX_AUDIO_CHUNK_BYTES).toBe(16_384);
  });

  test('chunking: 256 KB clip streams in <=16 KB frames and commit is single-write atomic', async () => {
    const sender = await makePhone('Sender');
    const receiver = await makePhone('Receiver');
    const fsA = makeIsolatedFileStore().fs;
    const fsB = makeIsolatedFileStore().fs;
    const big = bytesOf(262_144, 13);
    const { id, checksum } = await seedSentClip(sender, fsA, { bytes: big });
    const engineA = new TransferEngine(sender.transferDb, fsA);
    const engineB = new TransferEngine(receiver.transferDb, fsB);
    const { dcA } = wireEngines(engineA, engineB);
    engineA.setSyncAllowed(true);
    engineB.setSyncAllowed(true);
    await engineA.pumpOutbound();

    await waitFor(async () => {
      const row = await sender.api.getClipById(id);
      return row?.transfer_state === 'delivered';
    });
    const binaries = dcA.sent
      .filter((x): x is Uint8Array => typeof x !== 'string');
    expect(binaries.length).toBe(Math.ceil(262_144 / 16_384));
    for (const frame of binaries) {
      expect(frame.byteLength).toBeLessThanOrEqual(16_421);
      const decoded = decodeBinaryAudioFrame(frame);
      expect(decoded.ok).toBe(true);
    }
    expect(await fsB.sha256Hex('vault', `${id}.m4a`)).toBe(checksum);
    expect((await receiver.api.getClipById(id))?.audio_state).toBe('present');
  });

  test('synchronous dc.send() error resets sending clip to queued and clears waiter', async () => {
    const sender = await makePhone('Sender');
    const fsA = makeIsolatedFileStore().fs;
    const { id } = await seedSentClip(sender, fsA, { bytes: bytesOf(32, 3) });
    const throwingDc = new FakeChannel();
    const originalSend = throwingDc.send.bind(throwingDc);
    throwingDc.send = (data) => {
      if (typeof data !== 'string') throw new Error('DC_SEND_FAILED');
      originalSend(data);
    };
    const engine = new TransferEngine(sender.transferDb, fsA, { ackTimeoutMs: 50 });
    engine.attachChannel(throwingDc);
    engine.setSyncAllowed(true);
    await waitFor(async () => !engine.isOutboundBusy());

    const row = await sender.api.getClipById(id);
    expect(row?.transfer_state).toBe('queued');
  });

  test('handleDecodedBinaryFrame delivers clip without re-encoding', async () => {
    const receiver = await makePhone('Receiver');
    const fsB = makeIsolatedFileStore().fs;
    const dc = new FakeChannel();
    const engine = new TransferEngine(receiver.transferDb, fsB);
    engine.attachChannel(dc);
    engine.setSyncAllowed(true);

    const id = randomUuidV4();
    const payload = bytesOf(64, 9);
    const checksum = sha256Hex(payload);
    await engine.handleControlFrame(validMeta(id, payload));
    await engine.handleDecodedBinaryFrame(id.toUpperCase(), payload);
    await engine.handleControlFrame({
      type: 'CLIP_END',
      v: WIRE_PROTOCOL_VERSION,
      id: id.toUpperCase(),
      totalBytes: payload.byteLength,
      checksumSha256: checksum,
    });

    expect(await fsB.sha256Hex('vault', `${id}.m4a`)).toBe(checksum);
    expect((await receiver.api.getClipById(id))?.audio_state).toBe('present');
    expect(dc.sentFrames().at(-1)).toMatchObject({ type: 'ACK', id });
  });
});

describe('Delete-for-both audio tombstone guards', () => {
  test('late CLIP_META and direct commit cannot resurrect a deleted Kiss', async () => {
    const phone = await makePhone('Receiver');
    const fs = makeIsolatedFileStore().fs;
    const bytes = bytesOf(900, 7);
    const id = randomUuidV4();
    const meta = validMeta(id, bytes);
    await phone.api.deleteClipLocally(id, 5_000);

    const dc = new FakeChannel();
    const engine = new TransferEngine(phone.transferDb, fs, { now: () => 9_000 });
    engine.attachChannel(dc);
    engine.setSyncAllowed(true);

    await engine.handleControlFrame(meta);
    expect(dc.sentFrames().at(-1)).toMatchObject({ type: 'ACK', id });
    expect(engine.isInboundBusy()).toBe(false);
    expect(await phone.api.getClipById(id)).toBeNull();

    expect(
      await phone.api.commitReceivedClip({
        meta,
        expectedLocalDirection: 'received',
        localUri: `arsh/vault/${id}.m4a`,
        receivedAt: 9_000,
      })
    ).toBe(false);
    expect(await phone.api.getClipById(id)).toBeNull();
    expect(await fs.list('vault')).toHaveLength(0);
    expect(await fs.list('tmp/transfers')).toHaveLength(0);
  });
});
