// Phase 3.1 (V1.2 increment): persistent Moments (photos + short videos).
// Covers SQLite v3 -> v4 migration, capture normalization/cleanup, JPEG-only
// validation, queued -> delivered P2P transfer, duplicate skip, checksum/magic
// rejection, and offline queueing without touching manifest_gen.
import { openDatabaseAsync } from '../__mocks__/expo-sqlite';
import {
  getSchemaVersion,
  initSchema,
  MIGRATIONS,
  SCHEMA_SQL_V1,
  SCHEMA_VERSION,
} from '../src/storage/db';
import {
  deleteMediaItem as deleteMediaVaultItem,
  importLocalMediaBytes,
  updateMediaMetadata,
} from '../src/services/mediaVault';
import { TransferEngine } from '../src/services/transfer';
import {
  buildPhotoInstantFromCapture,
  cleanupPreview,
  type PhotoCaptureDeps,
} from '../src/services/photoCapture';
import {
  validatePhotoInstantBytes,
  validateVideoInstantBytes,
} from '../src/utils/media';
import {
  buildVideoInstantFromRecording,
  type VideoCaptureDeps,
} from '../src/services/videoCapture';
import { resolveMomentPermissions } from '../src/services/momentPermissions';
import { MomentSendQueue, MOMENT_UNDO_WINDOW_MS } from '../src/services/momentSendQueue';
import { randomUuidV4, sha256Hex } from '../src/utils/crypto';
import {
  WIRE_PROTOCOL_VERSION,
  MAX_PHOTO_INSTANT_BYTES,
  MAX_VIDEO_INSTANT_BYTES,
  VIDEO_INSTANT_MAX_MS,
  VIDEO_INSTANT_MIN_MS,
  type ClipMetaFrame,
} from '../src/types/models';
import {
  encodeBinaryAudioFrame,
  isVideoInstantMeta,
  isValidClipMeta,
  isValidClipEnd,
  isValidControlFrame,
  isValidDeleteClip,
  isValidDeleteMoment,
} from '../src/utils/protocol';
import {
  FakeChannel,
  makeIsolatedFileStore,
  makePhone,
  waitFor,
  wireEngines,
} from './helpers';

function makeJpeg(size = 40_000, fill = 0x5a): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01], 0);
  for (let i = 12; i < size; i++) bytes[i] = (i * 31 + fill) % 251;
  return bytes;
}

const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
  0x52,
]);

function photoMeta(id: string, bytes: Uint8Array, overrides: Partial<ClipMetaFrame> = {}): ClipMetaFrame {
  return {
    type: 'CLIP_META',
    v: WIRE_PROTOCOL_VERSION,
    id,
    item_kind: 'photo_instant',
    originDirection: 'sent_by_sender',
    isResync: false,
    createdAt: 1_700_000_000_000,
    durationMs: 0,
    fileSizeBytes: bytes.byteLength,
    checksumSha256: sha256Hex(bytes),
    contextTag: 'Evening',
    memoryNote: 'date night',
    moodTag: 'FOREVER',
    ...overrides,
  };
}

function makeMp4(size = 40_000, fill = 0x33): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32], 0);
  for (let i = 12; i < size; i++) bytes[i] = (i * 17 + fill) % 251;
  return bytes;
}

function videoMeta(id: string, bytes: Uint8Array, overrides: Partial<ClipMetaFrame> = {}): ClipMetaFrame {
  return {
    type: 'CLIP_META',
    v: WIRE_PROTOCOL_VERSION,
    id,
    item_kind: 'video_instant',
    originDirection: 'sent_by_sender',
    isResync: false,
    createdAt: 1_700_000_000_000,
    durationMs: 2_500,
    fileSizeBytes: bytes.byteLength,
    checksumSha256: sha256Hex(bytes),
    contextTag: 'Evening',
    memoryNote: 'little clip',
    moodTag: 'GIGGLES',
    isMuted: true,
    ...overrides,
  };
}

describe('Phase 3.1 schema v3 -> v4 migration', () => {
  test('adds sync columns in place and preserves existing media rows', async () => {
    const raw = await openDatabaseAsync(':memory:');
    await raw.execAsync(SCHEMA_SQL_V1);
    await raw.execAsync('PRAGMA user_version = 1');
    await raw.execAsync(MIGRATIONS.find((m) => m.version === 2)!.sql);
    await raw.execAsync('PRAGMA user_version = 2');
    await raw.execAsync(MIGRATIONS.find((m) => m.version === 3)!.sql);
    await raw.execAsync('PRAGMA user_version = 3');
    const id = randomUuidV4();
    await raw.runAsync(
      `INSERT INTO media_items (
         id, media_type, direction, file_name, file_size_bytes, checksum_sha256,
         duration_ms, note, mood_tag, time_of_day_tag, is_favorite, is_clip_locked,
         created_at_ms, imported_at_ms
       ) VALUES (?, 'photo', 'received', ?, 1234, ?, 0, 'kept note', 'FOREVER', 'Evening', 1, 1, 111, 222)`,
      id,
      `kiss_${id}.jpg`,
      'a'.repeat(64)
    );
    expect(await getSchemaVersion(raw as never)).toBe(3);

    await initSchema(raw as never);
    expect(await getSchemaVersion(raw as never)).toBe(SCHEMA_VERSION);
    expect(SCHEMA_VERSION).toBe(6);

    const row = await raw.getFirstAsync<Record<string, unknown>>(
      'SELECT * FROM media_items WHERE id = ?',
      id
    );
    expect(row).toMatchObject({
      id,
      note: 'kept note',
      mood_tag: 'FOREVER',
      is_favorite: 1,
      is_clip_locked: 1,
      sync_state: 'local_only',
      sent_at: null,
      received_at: null,
      attempt_count: 0,
      next_retry_at: null,
      last_error: null,
    });
    await expect(
      raw.runAsync("UPDATE media_items SET sync_state = 'bogus' WHERE id = ?", id)
    ).rejects.toThrow();
  });
});

describe('Phase 3.1 photo capture pipeline + JPEG validation', () => {
  test('normalizes through injected manipulator, returns preview, and deletes raw cache', async () => {
    const jpeg = makeJpeg(30_000);
    const deleted: string[] = [];
    const deps: PhotoCaptureDeps = {
      async normalize(uri) {
        expect(uri).toBe('cache://raw.jpg');
        return { uri: 'cache://normalized.jpg', width: 1080, height: 1440 };
      },
      async readBytes(uri) {
        expect(uri).toBe('cache://normalized.jpg');
        return jpeg;
      },
      async deleteFile(uri) {
        deleted.push(uri);
      },
    };
    const prepared = await buildPhotoInstantFromCapture('cache://raw.jpg', 3000, 4000, deps);
    expect(prepared.bytes).toEqual(jpeg);
    expect(prepared.width).toBe(1080);
    expect(prepared.height).toBe(1440);
    expect(prepared.previewUri).toBe('cache://normalized.jpg');
    expect(deleted).toEqual(['cache://raw.jpg']);
    await cleanupPreview(prepared.previewUri, deps);
    expect(deleted).toEqual(['cache://raw.jpg', 'cache://normalized.jpg']);
  });

  test('cleans up both cache files when validation or normalization fails', async () => {
    const deleted: string[] = [];
    const deps: PhotoCaptureDeps = {
      async normalize() {
        return { uri: 'cache://normalized.png', width: 100, height: 100 };
      },
      async readBytes() {
        return PNG;
      },
      async deleteFile(uri) {
        deleted.push(uri);
      },
    };
    await expect(
      buildPhotoInstantFromCapture('cache://raw.jpg', 100, 100, deps)
    ).rejects.toThrow();
    expect(deleted.sort()).toEqual(['cache://normalized.png', 'cache://raw.jpg']);

    const deletedOnThrow: string[] = [];
    await expect(
      buildPhotoInstantFromCapture('cache://raw2.jpg', 10, 10, {
        async normalize() {
          throw new Error('normalize failed');
        },
        async readBytes() {
          return new Uint8Array();
        },
        async deleteFile(uri) {
          deletedOnThrow.push(uri);
        },
      })
    ).rejects.toThrow('normalize failed');
    expect(deletedOnThrow).toEqual(['cache://raw2.jpg']);
  });

  test('accepts canonical JPEG only and enforces the 8 MiB instant ceiling', () => {
    expect(validatePhotoInstantBytes(makeJpeg()).extension).toBe('jpg');
    expect(() => validatePhotoInstantBytes(PNG)).toThrow();
    expect(() => validatePhotoInstantBytes(new Uint8Array(0))).toThrow('EMPTY_MEDIA_FILE');
    expect(() => validatePhotoInstantBytes(makeJpeg(MAX_PHOTO_INSTANT_BYTES + 1))).toThrow(
      'PHOTO_INSTANT_TOO_LARGE'
    );
  });

  test('queued capture is stored under kisses/ with canonical name, checksum, and queued state', async () => {
    const { fs } = makeIsolatedFileStore();
    const phone = await makePhone('A');
    const jpeg = makeJpeg(25_000);
    const row = await importLocalMediaBytes(fs, phone.api, jpeg, {
      declaredFileName: 'photo.jpg',
      declaredMimeType: 'image/jpeg',
      note: '  hi  ',
      moodTag: 'GIGGLES',
      timeOfDayTag: 'Evening',
      createdAtMs: 1_700_000_000_000,
      queueForSend: true,
    });
    expect(row.file_name).toBe(`kiss_${row.id}.jpg`);
    expect(row.sync_state).toBe('queued');
    expect(row.direction).toBe('sent');
    expect(row.checksum_sha256).toBe(sha256Hex(jpeg));
    expect(row.note).toBe('hi');
    expect(row.mood_tag).toBe('GIGGLES');
    expect(row.sent_at).toBeNull();
    expect(await fs.exists('kisses', row.file_name)).toBe(true);
    expect(await fs.list('kisses')).toHaveLength(1);

    // Save-to-vault uses the same canonical storage but stays local_only.
    const local = await importLocalMediaBytes(fs, phone.api, makeJpeg(1000, 7), {
      declaredFileName: 'photo.jpg',
      declaredMimeType: 'image/jpeg',
    });
    expect(local.sync_state).toBe('local_only');

    // PNG can never enter the instant send queue.
    await expect(
      importLocalMediaBytes(fs, phone.api, PNG, {
        declaredFileName: 'photo.png',
        queueForSend: true,
      })
    ).rejects.toThrow();
    expect(await phone.api.getAllMediaItems()).toHaveLength(2);
  });

  test('protocol validators accept photo meta and reject invalid tags/sizes', () => {
    const bytes = makeJpeg(1000);
    const id = randomUuidV4();
    const meta = photoMeta(id, bytes);
    expect(isValidClipMeta(meta)).toBe(true);
    expect(isValidControlFrame(meta)).toBe(true);
    expect(isValidClipEnd({ type: 'CLIP_END', v: WIRE_PROTOCOL_VERSION, id, totalBytes: bytes.byteLength, checksumSha256: sha256Hex(bytes) })).toBe(true);
    expect(isValidClipMeta({ ...meta, moodTag: 'NOPE' as never })).toBe(false);
    expect(isValidClipMeta({ ...meta, contextTag: 'Not a time tag', moodTag: 'FOREVER' })).toBe(false);
    expect(isValidClipMeta({ ...meta, durationMs: 1000 })).toBe(false);
    expect(isValidClipMeta({ ...meta, fileSizeBytes: MAX_PHOTO_INSTANT_BYTES + 1 })).toBe(false);
  });
});

describe('Phase 3.1 photo instant transfer', () => {
  test('offline queue drains online: queued -> delivered, partner receives permanently, manifest_gen untouched', async () => {
    const sender = await makePhone('Sender');
    const receiver = await makePhone('Receiver');
    const { fs: fsA } = makeIsolatedFileStore();
    const { fs: fsB } = makeIsolatedFileStore();
    const jpeg = makeJpeg(40_000);
    const row = await importLocalMediaBytes(fsA, sender.api, jpeg, {
      declaredFileName: 'photo.jpg',
      declaredMimeType: 'image/jpeg',
      note: 'miss you',
      moodTag: 'MISS_YOU',
      timeOfDayTag: 'Evening',
      createdAtMs: 1_700_000_123_456,
      queueForSend: true,
    });
    const genA = await sender.api.getManifestGen();
    const genB = await receiver.api.getManifestGen();

    const delivered: string[] = [];
    const received: string[] = [];
    const now = 5_000_000;
    const engineA = new TransferEngine(sender.transferDb, fsA, {
      now: () => now,
      onPhotoDelivered: (id) => delivered.push(id),
    });
    const engineB = new TransferEngine(receiver.transferDb, fsB, {
      now: () => now,
      onPhotoReceived: (id) => received.push(id),
    });

    // Offline: no channel yet, so the photo stays queued with nothing written.
    await engineA.pumpOutbound();
    expect((await sender.api.getMediaItemById(row.id))?.sync_state).toBe('queued');
    expect(await receiver.api.getAllMediaItems()).toHaveLength(0);

    wireEngines(engineA, engineB);
    engineA.setSyncAllowed(true);
    engineB.setSyncAllowed(true);
    await engineA.pumpOutbound();

    await waitFor(async () => {
      const sent = await sender.api.getMediaItemById(row.id);
      const got = await receiver.api.getMediaItemById(row.id);
      return sent?.sync_state === 'delivered' && got !== null;
    });

    const sentRow = (await sender.api.getMediaItemById(row.id))!;
    expect(sentRow.sent_at).toBe(now);
    expect(sentRow.attempt_count).toBe(0);
    expect(sentRow.last_error).toBeNull();
    expect(await fsA.exists('kisses', row.file_name)).toBe(true); // sender keeps its copy
    expect(await fsA.exists('vault', `${row.id}.m4a`)).toBe(false);

    const gotRow = (await receiver.api.getMediaItemById(row.id))!;
    expect(gotRow).toMatchObject({
      id: row.id,
      media_type: 'photo',
      direction: 'received',
      file_name: `kiss_${row.id}.jpg`,
      file_size_bytes: jpeg.byteLength,
      checksum_sha256: sha256Hex(jpeg),
      note: 'miss you',
      mood_tag: 'MISS_YOU',
      time_of_day_tag: 'Evening',
      sync_state: 'delivered',
      sent_at: null,
      received_at: now,
      created_at_ms: 1_700_000_123_456,
    });
    expect(await fsB.list('kisses')).toHaveLength(1);
    expect(await fsB.sha256Hex('kisses', `kiss_${row.id}.jpg`)).toBe(sha256Hex(jpeg));
    expect(await fsB.list('tmp/transfers')).toHaveLength(0);
    expect(delivered).toEqual([row.id]);
    expect(received).toEqual([row.id]);
    // Photo instants never bump audio manifest_gen on either phone.
    expect(await sender.api.getManifestGen()).toBe(genA);
    expect(await receiver.api.getManifestGen()).toBe(genB);
    expect(await receiver.api.getAllClips()).toHaveLength(0);

    // Duplicate resend: same id/checksum is ACKed, existing local edits survive.
    await updateMediaMetadata(receiver.api, row.id, { note: 'receiver edit', isFavorite: true });
    await sender.api.raw.runAsync(
      "UPDATE media_items SET sync_state = 'queued', sent_at = NULL WHERE id = ?",
      row.id
    );
    await engineA.pumpOutbound();
    await waitFor(async () => {
      const sent = await sender.api.getMediaItemById(row.id);
      return sent?.sync_state === 'delivered';
    });
    const kept = (await receiver.api.getMediaItemById(row.id))!;
    expect(kept.note).toBe('receiver edit');
    expect(kept.is_favorite).toBe(1);
    expect(await fsB.list('kisses')).toHaveLength(1);
    expect(await receiver.api.getAllMediaItems()).toHaveLength(1);
  });

  test('receiver rejects checksum mismatch and non-JPEG bytes without leaving files or rows', async () => {
    const phone = await makePhone('Receiver');
    const { fs } = makeIsolatedFileStore();
    const dc = new FakeChannel();
    const engine = new TransferEngine(phone.transferDb, fs);
    engine.attachChannel(dc);

    // Wrong checksum (meta says a different hash than the chunks/end).
    const jpeg = makeJpeg(1000);
    const badId = randomUuidV4();
    const wrongChecksum = 'b'.repeat(64);
    const meta = photoMeta(badId, jpeg, { checksumSha256: wrongChecksum });
    await engine.handleControlFrame(meta);
    await engine.handleBinaryFrame(encodeBinaryAudioFrame(badId, jpeg));
    await engine.handleControlFrame({
      type: 'CLIP_END',
      v: WIRE_PROTOCOL_VERSION,
      id: badId,
      totalBytes: jpeg.byteLength,
      checksumSha256: wrongChecksum,
    });
    expect(dc.sentFrames().at(-1)).toMatchObject({
      type: 'NACK',
      id: badId,
      reason: 'CHECKSUM_MISMATCH',
    });
    expect(await phone.api.getMediaItemById(badId)).toBeNull();
    expect(await fs.list('kisses')).toHaveLength(0);

    // Correct checksum over PNG magic bytes: valid hash, invalid photo format.
    const pngId = randomUuidV4();
    const pngMeta = photoMeta(pngId, PNG);
    await engine.handleControlFrame(pngMeta);
    await engine.handleBinaryFrame(encodeBinaryAudioFrame(pngId, PNG));
    await engine.handleControlFrame({
      type: 'CLIP_END',
      v: WIRE_PROTOCOL_VERSION,
      id: pngId,
      totalBytes: PNG.byteLength,
      checksumSha256: sha256Hex(PNG),
    });
    expect(dc.sentFrames().at(-1)).toMatchObject({
      type: 'NACK',
      id: pngId,
      reason: 'INVALID_FRAME',
    });
    expect(await phone.api.getMediaItemById(pngId)).toBeNull();
    expect(await fs.list('kisses')).toHaveLength(0);
    expect(await fs.list('tmp/transfers')).toHaveLength(0);
    expect(engine.isInboundBusy()).toBe(false);
  });

  test('tampered chunk in transit triggers retry state on sender, then resend succeeds', async () => {
    const sender = await makePhone('Sender');
    const receiver = await makePhone('Receiver');
    const { fs: fsA } = makeIsolatedFileStore();
    const { fs: fsB } = makeIsolatedFileStore();
    const jpeg = makeJpeg(40_000);
    const row = await importLocalMediaBytes(fsA, sender.api, jpeg, {
      queueForSend: true,
      note: 'retry me',
    });
    let now = 10_000;
    const engineA = new TransferEngine(sender.transferDb, fsA, {
      now: () => now,
      ackTimeoutMs: 80,
    });
    const engineB = new TransferEngine(receiver.transferDb, fsB, { now: () => now });
    const { dcA } = wireEngines(engineA, engineB);
    let flip = true;
    const original = dcA.onSend!;
    dcA.onSend = (data) => {
      if (flip && typeof data !== 'string') {
        flip = false;
        data[data.byteLength - 1] ^= 0xff;
      }
      original(data);
    };
    engineA.setSyncAllowed(true);
    engineB.setSyncAllowed(true);
    await engineA.pumpOutbound();

    await waitFor(async () => {
      const sent = await sender.api.getMediaItemById(row.id);
      return sent?.sync_state === 'queued' && sent.last_error === 'CHECKSUM_MISMATCH';
    });
    const retry = (await sender.api.getMediaItemById(row.id))!;
    expect(retry.attempt_count).toBe(1);
    expect(retry.next_retry_at).toBe(now + 5_000);
    expect(await receiver.api.getMediaItemById(row.id)).toBeNull();
    expect(await fsB.list('kisses')).toHaveLength(0);

    now += 5_001;
    await engineA.pumpOutbound();
    await waitFor(async () => {
      return (await sender.api.getMediaItemById(row.id))?.sync_state === 'delivered';
    });
    expect(await receiver.api.getMediaItemById(row.id)).not.toBeNull();
    expect(await fsB.sha256Hex('kisses', `kiss_${row.id}.jpg`)).toBe(sha256Hex(jpeg));
  });
});


describe('Phase 3.1 Moments: photo tap send + 3 s Undo grace', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test('queues a photo, waits 3 s before dispatch, and Undo deletes row + file without sending', async () => {
    jest.useFakeTimers();
    const phone = await makePhone('Sender');
    const { fs } = makeIsolatedFileStore();
    let dispatched = 0;
    const queue = new MomentSendQueue({
      dispatch: () => {
        dispatched += 1;
      },
      deleteMoment: (id) => deleteMediaVaultItem(fs, phone.api, id),
    });

    const photo = makeJpeg(30_000);
    const row = await importLocalMediaBytes(fs, phone.api, photo, {
      declaredFileName: 'photo.jpg',
      declaredMimeType: 'image/jpeg',
      queueForSend: true,
      instantKind: 'photo',
      note: 'tap',
    });
    queue.schedule(row.id);
    expect(queue.isPending(row.id)).toBe(true);
    expect(dispatched).toBe(0);
    jest.advanceTimersByTime(MOMENT_UNDO_WINDOW_MS - 1);
    expect(dispatched).toBe(0);
    expect(await phone.api.getMediaItemById(row.id)).not.toBeNull();

    // Undo cancels dispatch and removes local row/file cleanly.
    expect(await queue.undo(row.id)).toBe(true);
    expect(queue.isPending(row.id)).toBe(false);
    expect(await phone.api.getMediaItemById(row.id)).toBeNull();
    expect(await fs.exists('kisses', row.file_name)).toBe(false);
    expect(await fs.list('kisses')).toHaveLength(0);
    jest.advanceTimersByTime(MOMENT_UNDO_WINDOW_MS + 10);
    expect(dispatched).toBe(0);
  });

  test('persists next_retry_at so incidental pumpOutbound cannot bypass the Undo window', async () => {
    const { fs } = makeIsolatedFileStore();
    const phone = await makePhone('Sender');
    const row = await importLocalMediaBytes(fs, phone.api, makeJpeg(16_000), {
      queueForSend: true,
      instantKind: 'photo',
      nextRetryAt: 5_000,
    });
    expect(row.next_retry_at).toBe(5_000);
    expect(await phone.api.getNextQueuedPhotoInstant(4_999)).toBeNull();
    expect((await phone.api.getNextQueuedPhotoInstant(5_000))?.id).toBe(row.id);
  });

  test('dispatches exactly once after the grace window when not undone', async () => {
    jest.useFakeTimers();
    const phone = await makePhone('Sender');
    const { fs } = makeIsolatedFileStore();
    let dispatched = 0;
    const queue = new MomentSendQueue({
      dispatch: () => {
        dispatched += 1;
      },
      deleteMoment: (id) => deleteMediaVaultItem(fs, phone.api, id),
    });
    const row = await importLocalMediaBytes(fs, phone.api, makeJpeg(20_000), {
      queueForSend: true,
    });
    queue.schedule(row.id);
    jest.advanceTimersByTime(MOMENT_UNDO_WINDOW_MS);
    expect(dispatched).toBe(1);
    expect(await phone.api.getMediaItemById(row.id)).not.toBeNull();
    expect(await fs.exists('kisses', row.file_name)).toBe(true);
    // Undo after the window is a no-op.
    expect(await queue.undo(row.id)).toBe(false);
    queue.dispose();
  });
});

describe('Phase 3.1 Moments: video capture pipeline + validation', () => {
  test('discards videos shorter than 1.0 s silently and cleans the temp file', async () => {
    const deleted: string[] = [];
    const deps: VideoCaptureDeps = {
      async readBytes() {
        throw new Error('should not read a sub-second recording');
      },
      async deleteFile(uri) {
        deleted.push(uri);
      },
    };
    const result = await buildVideoInstantFromRecording(
      'cache://short.mp4',
      VIDEO_INSTANT_MIN_MS - 1,
      { isMuted: false },
      deps
    );
    expect(result).toBeNull();
    expect(deleted).toEqual(['cache://short.mp4']);
  });

  test('builds a valid >= 1.0 s video with mute state, SHA-256, and temp cleanup', async () => {
    const mp4 = makeMp4(35_000);
    const deleted: string[] = [];
    const deps: VideoCaptureDeps = {
      async readBytes(uri) {
        expect(uri).toBe('cache://raw.mp4');
        return mp4;
      },
      async deleteFile(uri) {
        deleted.push(uri);
      },
    };
    const prepared = await buildVideoInstantFromRecording(
      'cache://raw.mp4',
      VIDEO_INSTANT_MIN_MS,
      { isMuted: true },
      deps
    );
    expect(prepared).not.toBeNull();
    expect(prepared!.bytes).toEqual(mp4);
    expect(prepared!.durationMs).toBe(1_000);
    expect(prepared!.isMuted).toBe(true);
    expect(prepared!.sha256).toBe(sha256Hex(mp4));
    expect(deleted).toEqual(['cache://raw.mp4']);

    const unmutedDeleted: string[] = [];
    const unmuted = await buildVideoInstantFromRecording(
      'cache://raw2.mp4',
      VIDEO_INSTANT_MAX_MS,
      { isMuted: false },
      {
        async readBytes() {
          return mp4;
        },
        async deleteFile(uri) {
          unmutedDeleted.push(uri);
        },
      }
    );
    expect(unmuted!.isMuted).toBe(false);
    expect(unmuted!.durationMs).toBe(30_000);
    expect(unmutedDeleted).toEqual(['cache://raw2.mp4']);
  });

  test('rejects non-MP4 magic, >30 s, and >50 MiB while always deleting the temp file', async () => {
    const deleted: string[] = [];
    const baseDeps = (bytes: Uint8Array): VideoCaptureDeps => ({
      async readBytes() {
        return bytes;
      },
      async deleteFile(uri) {
        deleted.push(uri);
      },
    });
    await expect(
      buildVideoInstantFromRecording('cache://png.mp4', 2_000, {}, baseDeps(PNG))
    ).rejects.toThrow('VIDEO_INSTANT_MUST_BE_MP4');
    expect(deleted).toContain('cache://png.mp4');

    await expect(
      buildVideoInstantFromRecording(
        'cache://long.mp4',
        VIDEO_INSTANT_MAX_MS + 1,
        {},
        baseDeps(makeMp4(1_000))
      )
    ).rejects.toThrow('VIDEO_INSTANT_TOO_LONG');
    expect(deleted).toContain('cache://long.mp4');

    expect(() =>
      validateVideoInstantBytes(makeMp4(1_000), { durationMs: 999, isMuted: false })
    ).toThrow('VIDEO_INSTANT_TOO_SHORT');
    expect(() =>
      validateVideoInstantBytes(makeMp4(1_000), { durationMs: 30_001, isMuted: false })
    ).toThrow('VIDEO_INSTANT_TOO_LONG');
    expect(() => validateVideoInstantBytes(PNG, { durationMs: 2_000 })).toThrow(
      'VIDEO_INSTANT_MUST_BE_MP4'
    );
    const tooLarge = new Uint8Array(MAX_VIDEO_INSTANT_BYTES + 1);
    tooLarge.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70], 0);
    expect(() => validateVideoInstantBytes(tooLarge, { durationMs: 2_000 })).toThrow(
      'VIDEO_INSTANT_TOO_LARGE'
    );
  });

  test('queued video is stored under kisses/ with duration, mute state, checksum, and queued sync', async () => {
    const { fs } = makeIsolatedFileStore();
    const phone = await makePhone('A');
    const mp4 = makeMp4(22_000);
    const row = await importLocalMediaBytes(fs, phone.api, mp4, {
      queueForSend: true,
      instantKind: 'video',
      durationMs: 2_400,
      isMuted: true,
      note: ' muted clip ',
      moodTag: 'MISS_YOU',
      timeOfDayTag: 'Evening',
      createdAtMs: 1_700_000_000_000,
    });
    expect(row).toMatchObject({
      media_type: 'video',
      direction: 'sent',
      file_name: `kiss_${row.id}.mp4`,
      file_size_bytes: mp4.byteLength,
      checksum_sha256: sha256Hex(mp4),
      duration_ms: 2_400,
      is_muted: 1,
      note: 'muted clip',
      mood_tag: 'MISS_YOU',
      sync_state: 'queued',
    });
    expect(await fs.exists('kisses', row.file_name)).toBe(true);

    const unmuted = await importLocalMediaBytes(fs, phone.api, makeMp4(18_000), {
      queueForSend: true,
      instantKind: 'video',
      durationMs: 1_200,
      isMuted: false,
    });
    expect(unmuted.is_muted).toBe(0);

    // Non-MP4 bytes and sub-second videos cannot enter the video queue.
    await expect(
      importLocalMediaBytes(fs, phone.api, PNG, {
        queueForSend: true,
        instantKind: 'video',
        durationMs: 2_000,
      })
    ).rejects.toThrow();
    await expect(
      importLocalMediaBytes(fs, phone.api, mp4, {
        queueForSend: true,
        instantKind: 'video',
        durationMs: 999,
      })
    ).rejects.toThrow('VIDEO_INSTANT_TOO_SHORT');
  });

  test('protocol accepts video_instant meta and rejects bad duration/size/mute types', () => {
    const bytes = makeMp4(2_000);
    const id = randomUuidV4();
    const meta = videoMeta(id, bytes);
    expect(isVideoInstantMeta(meta)).toBe(true);
    expect(isValidClipMeta(meta)).toBe(true);
    expect(isValidControlFrame(meta)).toBe(true);
    expect(isValidClipMeta({ ...meta, isMuted: undefined })).toBe(true);
    expect(isValidClipMeta({ ...meta, durationMs: 999 })).toBe(false);
    expect(isValidClipMeta({ ...meta, durationMs: 30_001 })).toBe(false);
    expect(isValidClipMeta({ ...meta, fileSizeBytes: MAX_VIDEO_INSTANT_BYTES + 1 })).toBe(false);
    expect(isValidClipMeta({ ...meta, isMuted: 'yes' as never })).toBe(false);
    expect(isValidClipMeta({ ...meta, moodTag: 'NOPE' as never })).toBe(false);
    expect(
      isValidClipEnd({
        type: 'CLIP_END',
        v: WIRE_PROTOCOL_VERSION,
        id,
        totalBytes: MAX_VIDEO_INSTANT_BYTES,
        checksumSha256: sha256Hex(bytes),
      })
    ).toBe(true);
    expect(
      isValidClipEnd({
        type: 'CLIP_END',
        v: WIRE_PROTOCOL_VERSION,
        id,
        totalBytes: MAX_VIDEO_INSTANT_BYTES + 1,
        checksumSha256: sha256Hex(bytes),
      })
    ).toBe(false);
  });

  test('camera granted + mic denied allows photos and muted videos without blocking the sheet', () => {
    const denied = resolveMomentPermissions(
      { granted: true, canAskAgain: true, status: 'granted' },
      { granted: false, canAskAgain: false, status: 'denied' }
    );
    expect(denied).toMatchObject({
      cameraStatus: 'granted',
      microphoneStatus: 'denied',
      canUseCamera: true,
      canRecordVideo: true,
      canRecordUnmutedVideo: false,
      forceMutedVideo: true,
      showMicDeniedHint: true,
      cameraAction: 'none',
      microphoneAction: 'openSettings',
    });

    const undetermined = resolveMomentPermissions(
      { granted: false, canAskAgain: true, status: 'undetermined' },
      { granted: false, canAskAgain: true, status: 'undetermined' }
    );
    expect(undetermined.canUseCamera).toBe(false);
    expect(undetermined.cameraAction).toBe('request');
    expect(undetermined.microphoneAction).toBe('request');

    const cameraDenied = resolveMomentPermissions(
      { granted: false, canAskAgain: false, status: 'denied' },
      null
    );
    expect(cameraDenied.cameraAction).toBe('openSettings');
    expect(cameraDenied.canUseCamera).toBe(false);

    const bothGranted = resolveMomentPermissions(
      { granted: true, canAskAgain: true, status: 'granted' },
      { granted: true, canAskAgain: true, status: 'granted' }
    );
    expect(bothGranted).toMatchObject({
      canUseCamera: true,
      canRecordUnmutedVideo: true,
      forceMutedVideo: false,
      showMicDeniedHint: false,
    });
  });
});

describe('Phase 3.1 Moments: video_instant P2P transfer', () => {
  test('multi-chunk video drains queued -> delivered, receiver commits atomically then ACKs, duplicate preserves edits', async () => {
    const sender = await makePhone('Sender');
    const receiver = await makePhone('Receiver');
    const { fs: fsA } = makeIsolatedFileStore();
    const { fs: fsB } = makeIsolatedFileStore();
    const mp4 = makeMp4(45_000);
    const row = await importLocalMediaBytes(fsA, sender.api, mp4, {
      queueForSend: true,
      instantKind: 'video',
      durationMs: 3_200,
      isMuted: true,
      note: 'miss you',
      moodTag: 'MISS_YOU',
      timeOfDayTag: 'Evening',
      createdAtMs: 1_700_000_123_456,
    });
    expect(mp4.byteLength).toBeGreaterThan(16_384 * 2);
    const genA = await sender.api.getManifestGen();
    const genB = await receiver.api.getManifestGen();
    const now = 7_000_000;
    const delivered: string[] = [];
    const received: string[] = [];
    const engineA = new TransferEngine(sender.transferDb, fsA, {
      now: () => now,
      onPhotoDelivered: (id) => delivered.push(id),
    });
    const engineB = new TransferEngine(receiver.transferDb, fsB, {
      now: () => now,
      onPhotoReceived: (id) => received.push(id),
    });
    const { dcA } = wireEngines(engineA, engineB);
    engineA.setSyncAllowed(true);
    engineB.setSyncAllowed(true);
    await engineA.pumpOutbound();

    await waitFor(async () => {
      const sent = await sender.api.getMediaItemById(row.id);
      const got = await receiver.api.getMediaItemById(row.id);
      return sent?.sync_state === 'delivered' && got !== null;
    });

    // 45 KB / 16 KB = 3 binary chunk frames plus CLIP_META + CLIP_END.
    const binaryFrames = dcA.sent.filter((f) => typeof f !== 'string');
    expect(binaryFrames).toHaveLength(3);

    const sentRow = (await sender.api.getMediaItemById(row.id))!;
    expect(sentRow).toMatchObject({ sync_state: 'delivered', sent_at: now, is_muted: 1 });
    const gotRow = (await receiver.api.getMediaItemById(row.id))!;
    expect(gotRow).toMatchObject({
      id: row.id,
      media_type: 'video',
      direction: 'received',
      file_name: `kiss_${row.id}.mp4`,
      file_size_bytes: mp4.byteLength,
      checksum_sha256: sha256Hex(mp4),
      duration_ms: 3_200,
      is_muted: 1,
      note: 'miss you',
      mood_tag: 'MISS_YOU',
      time_of_day_tag: 'Evening',
      sync_state: 'delivered',
      sent_at: null,
      received_at: now,
      created_at_ms: 1_700_000_123_456,
    });
    expect(await fsB.sha256Hex('kisses', `kiss_${row.id}.mp4`)).toBe(sha256Hex(mp4));
    expect(await fsB.list('tmp/transfers')).toHaveLength(0);
    expect(await fsA.exists('kisses', row.file_name)).toBe(true);
    expect(await fsA.exists('vault', `${row.id}.m4a`)).toBe(false);
    expect(delivered).toEqual([row.id]);
    expect(received).toEqual([row.id]);
    expect(await sender.api.getManifestGen()).toBe(genA);
    expect(await receiver.api.getManifestGen()).toBe(genB);
    expect(await receiver.api.getAllClips()).toHaveLength(0);

    // Duplicate resend: ACK without rewriting; receiver edits survive.
    await updateMediaMetadata(receiver.api, row.id, { note: 'receiver edit', isFavorite: true });
    await sender.api.raw.runAsync(
      "UPDATE media_items SET sync_state = 'queued', sent_at = NULL WHERE id = ?",
      row.id
    );
    await engineA.pumpOutbound();
    await waitFor(async () => {
      const sent = await sender.api.getMediaItemById(row.id);
      return sent?.sync_state === 'delivered';
    });
    const kept = (await receiver.api.getMediaItemById(row.id))!;
    expect(kept.note).toBe('receiver edit');
    expect(kept.is_favorite).toBe(1);
    expect(await fsB.list('kisses')).toHaveLength(1);
  });

  test('receiver validates MP4 magic/checksum before disk and cleans temp files on failure', async () => {
    const phone = await makePhone('Receiver');
    const { fs } = makeIsolatedFileStore();
    const dc = new FakeChannel();
    const engine = new TransferEngine(phone.transferDb, fs);
    engine.attachChannel(dc);

    // Correct checksum but JPEG bytes disguised as a video moment.
    const jpeg = makeJpeg(2_000);
    const wrongMagicId = randomUuidV4();
    const wrongMagicMeta = videoMeta(wrongMagicId, jpeg);
    await engine.handleControlFrame(wrongMagicMeta);
    await engine.handleBinaryFrame(encodeBinaryAudioFrame(wrongMagicId, jpeg));
    await engine.handleControlFrame({
      type: 'CLIP_END',
      v: WIRE_PROTOCOL_VERSION,
      id: wrongMagicId,
      totalBytes: jpeg.byteLength,
      checksumSha256: sha256Hex(jpeg),
    });
    expect(dc.sentFrames().at(-1)).toMatchObject({
      type: 'NACK',
      id: wrongMagicId,
      reason: 'INVALID_FRAME',
    });
    expect(await phone.api.getMediaItemById(wrongMagicId)).toBeNull();
    expect(await fs.list('kisses')).toHaveLength(0);
    expect(await fs.list('tmp/transfers')).toHaveLength(0);
    expect(engine.isInboundBusy()).toBe(false);

    // Valid MP4 bytes with a mismatched SHA-256 are rejected before disk.
    const mp4 = makeMp4(20_000);
    const badHashId = randomUuidV4();
    const wrongHash = 'c'.repeat(64);
    const badHashMeta = videoMeta(badHashId, mp4, { checksumSha256: wrongHash });
    await engine.handleControlFrame(badHashMeta);
    await engine.handleBinaryFrame(encodeBinaryAudioFrame(badHashId, mp4.subarray(0, 16_384)));
    await engine.handleBinaryFrame(encodeBinaryAudioFrame(badHashId, mp4.subarray(16_384)));
    await engine.handleControlFrame({
      type: 'CLIP_END',
      v: WIRE_PROTOCOL_VERSION,
      id: badHashId,
      totalBytes: mp4.byteLength,
      checksumSha256: wrongHash,
    });
    expect(dc.sentFrames().at(-1)).toMatchObject({
      type: 'NACK',
      id: badHashId,
      reason: 'CHECKSUM_MISMATCH',
    });
    expect(await phone.api.getMediaItemById(badHashId)).toBeNull();
    expect(await fs.list('kisses')).toHaveLength(0);
    expect(await fs.list('tmp/transfers')).toHaveLength(0);
    expect(engine.isInboundBusy()).toBe(false);

    // Oversized/out-of-range video metadata is rejected as an invalid frame.
    const badSizeId = randomUuidV4();
    const badMeta = videoMeta(badSizeId, mp4, {
      fileSizeBytes: MAX_VIDEO_INSTANT_BYTES + 1,
    });
    await engine.handleControlFrame(badMeta);
    expect(dc.sentFrames().at(-1)).toMatchObject({
      type: 'NACK',
      id: badSizeId,
      reason: 'INVALID_FRAME',
    });
    expect(await phone.api.getMediaItemById(badSizeId)).toBeNull();
  });

  test('receiver commits row + atomic kisses/*.mp4 move before ACK and cleans temp', async () => {
    const phone = await makePhone('Receiver');
    const { fs } = makeIsolatedFileStore();
    const dc = new FakeChannel();
    const received: string[] = [];
    const engine = new TransferEngine(phone.transferDb, fs, {
      now: () => 9_000,
      onPhotoReceived: (id) => received.push(id),
    });
    engine.setSyncAllowed(true);
    engine.attachChannel(dc);
    const mp4 = makeMp4(20_000);
    const id = randomUuidV4();
    const meta = videoMeta(id, mp4, { isMuted: false });
    await engine.handleControlFrame(meta);
    // No row or file exists before CLIP_END.
    expect(await phone.api.getMediaItemById(id)).toBeNull();
    expect(await fs.list('kisses')).toHaveLength(0);

    await engine.handleBinaryFrame(encodeBinaryAudioFrame(id, mp4.subarray(0, 16_384)));
    expect(await phone.api.getMediaItemById(id)).toBeNull();
    await engine.handleBinaryFrame(encodeBinaryAudioFrame(id, mp4.subarray(16_384)));
    await engine.handleControlFrame({
      type: 'CLIP_END',
      v: WIRE_PROTOCOL_VERSION,
      id,
      totalBytes: mp4.byteLength,
      checksumSha256: sha256Hex(mp4),
    });
    await waitFor(async () => (await phone.api.getMediaItemById(id)) !== null);

    const row = (await phone.api.getMediaItemById(id))!;
    expect(row).toMatchObject({
      media_type: 'video',
      direction: 'received',
      file_name: `kiss_${id}.mp4`,
      sync_state: 'delivered',
      received_at: 9_000,
      duration_ms: 2_500,
      is_muted: 0,
    });
    expect(await fs.sha256Hex('kisses', `kiss_${id}.mp4`)).toBe(sha256Hex(mp4));
    expect(await fs.list('tmp/transfers')).toHaveLength(0);
    expect(received).toEqual([id]);
    const ack = dc.sentFrames().find((f) => f.type === 'ACK' && f.id === id);
    expect(ack).toMatchObject({ type: 'ACK', id, receivedAt: 9_000 });
  });
});


describe('Delete for both: Moments (DELETE_MOMENT + deleted_media_ids)', () => {
  test('online round-trip deletes file + row on both phones, records tombstones, and ACKs', async () => {
    const sender = await makePhone('Sender');
    const receiver = await makePhone('Receiver');
    const { fs: fsA } = makeIsolatedFileStore();
    const { fs: fsB } = makeIsolatedFileStore();
    const jpeg = makeJpeg(30_000);
    const now = 9_000;
    const row = await importLocalMediaBytes(fsA, sender.api, jpeg, {
      queueForSend: true,
      instantKind: 'photo',
      note: 'delete me',
    });
    const engineA = new TransferEngine(sender.transferDb, fsA, { now: () => now });
    const engineB = new TransferEngine(receiver.transferDb, fsB, { now: () => now });
    const { dcA, dcB } = wireEngines(engineA, engineB);
    engineA.setSyncAllowed(true);
    engineB.setSyncAllowed(true);
    await engineA.pumpOutbound();
    await waitFor(async () => {
      const sent = await sender.api.getMediaItemById(row.id);
      const got = await receiver.api.getMediaItemById(row.id);
      return sent?.sync_state === 'delivered' && got !== null;
    });
    expect(await fsB.exists('kisses', row.file_name)).toBe(true);

    expect(await engineA.deleteMediaItem(row.id)).toBe(true);
    await waitFor(async () => receiver.api.isMediaTombstoned(row.id));

    // Sender: local file + media_items row gone, tombstone persisted, frame sent.
    expect(await sender.api.getMediaItemById(row.id)).toBeNull();
    expect(await fsA.exists('kisses', row.file_name)).toBe(false);
    expect(await sender.api.isMediaTombstoned(row.id)).toBe(true);
    expect((await sender.api.getMediaTombstones())[0]).toMatchObject({
      id: row.id,
      deleted_at: now,
    });
    expect(dcA.sentFrames().some((f) => f.type === 'DELETE_MOMENT' && f.id === row.id)).toBe(true);

    // Receiver: DELETE_MOMENT removed file + row, inserted tombstone, sent ACK.
    expect(await receiver.api.getMediaItemById(row.id)).toBeNull();
    expect(await fsB.exists('kisses', row.file_name)).toBe(false);
    expect(await receiver.api.isMediaTombstoned(row.id)).toBe(true);
    expect((await receiver.api.getMediaTombstones())[0]).toMatchObject({
      id: row.id,
      deleted_at: now,
    });
    expect(
      dcB.sentFrames().some((f) => f.type === 'ACK' && f.id === row.id)
    ).toBe(true);
  });

  test('offline delete queues the tombstone and flushes DELETE_MOMENT on next connect', async () => {
    const sender = await makePhone('Sender');
    const receiver = await makePhone('Receiver');
    const { fs: fsA } = makeIsolatedFileStore();
    const { fs: fsB } = makeIsolatedFileStore();
    const jpeg = makeJpeg(22_000);
    const id = randomUuidV4();
    const createdAtMs = 1_700_000_000_000;
    const checksum = sha256Hex(jpeg);
    await importLocalMediaBytes(fsA, sender.api, jpeg, {
      declaredFileName: 'photo.jpg',
      declaredMimeType: 'image/jpeg',
      createdAtMs,
      queueForSend: false,
    });
    // Seed the same Moment id on the partner phone so delete-for-both has a target.
    const senderItems = await sender.api.getAllMediaItems();
    const senderRow = senderItems[0];
    await fsB.writeBytes('kisses', senderRow.file_name, jpeg);
    await receiver.api.commitReceivedMediaInstant({
      id: senderRow.id,
      mediaType: 'photo',
      durationMs: 0,
      checksumSha256: checksum,
      fileSizeBytes: jpeg.byteLength,
      note: '',
      moodTag: 'BIG_KISS',
      timeOfDayTag: 'Morning',
      createdAtMs,
      receivedAt: 8_000,
    });
    expect((await receiver.api.getMediaItemById(senderRow.id))?.id).toBe(senderRow.id);
    expect(id).not.toBe(senderRow.id);

    const now = 12_000;
    const engineA = new TransferEngine(sender.transferDb, fsA, { now: () => now });
    const engineB = new TransferEngine(receiver.transferDb, fsB, { now: () => now });

    // No channel yet: delete is local + queued, partner keeps its copy.
    await engineA.deleteMediaItem(senderRow.id);
    expect(await sender.api.getMediaItemById(senderRow.id)).toBeNull();
    expect(await fsA.exists('kisses', senderRow.file_name)).toBe(false);
    expect(await sender.api.getMediaTombstones()).toHaveLength(1);
    expect((await receiver.api.getMediaItemById(senderRow.id))?.id).toBe(senderRow.id);

    // Reconnect: persisted tombstones flush once the channel is verified/allowed.
    const { dcA } = wireEngines(engineA, engineB);
    engineA.setSyncAllowed(true);
    engineB.setSyncAllowed(true);
    await waitFor(async () => receiver.api.isMediaTombstoned(senderRow.id));

    expect(await receiver.api.getMediaItemById(senderRow.id)).toBeNull();
    expect(await fsB.exists('kisses', senderRow.file_name)).toBe(false);
    expect(dcA.sentFrames().some((f) => f.type === 'DELETE_MOMENT' && f.id === senderRow.id)).toBe(
      true
    );
  });

  test('rejects late/duplicate chunks and direct commits after DELETE_MOMENT tombstone', async () => {
    const phone = await makePhone('Receiver');
    const { fs } = makeIsolatedFileStore();
    const jpeg = makeJpeg(2_000);
    const id = randomUuidV4();
    await phone.api.deleteMediaItemWithTombstone(id, 7_000, fs);

    const dc = new FakeChannel();
    const engine = new TransferEngine(phone.transferDb, fs, { now: () => 9_000 });
    engine.attachChannel(dc);
    engine.setSyncAllowed(true);

    // Delayed CLIP_META is ACKed immediately without opening an inbound session.
    await engine.handleControlFrame(photoMeta(id, jpeg));
    expect(dc.sentFrames().at(-1)).toMatchObject({ type: 'ACK', id });
    expect(engine.isInboundBusy()).toBe(false);
    expect(await phone.api.getMediaItemById(id)).toBeNull();

    // Late binary chunk and CLIP_END cannot create the file or row.
    await engine.handleBinaryFrame(encodeBinaryAudioFrame(id, jpeg));
    expect(dc.sentFrames().at(-1)).toMatchObject({
      type: 'NACK',
      id,
      reason: 'UNEXPECTED_CHUNK',
    });
    await engine.handleControlFrame({
      type: 'CLIP_END',
      v: WIRE_PROTOCOL_VERSION,
      id,
      totalBytes: jpeg.byteLength,
      checksumSha256: sha256Hex(jpeg),
    });
    expect(dc.sentFrames().at(-1)).toMatchObject({
      type: 'NACK',
      id,
      reason: 'UNEXPECTED_CHUNK',
    });
    expect(await phone.api.getMediaItemById(id)).toBeNull();
    expect(await fs.list('kisses')).toHaveLength(0);
    expect(await fs.list('tmp/transfers')).toHaveLength(0);

    // Even a direct late media commit is rejected by the tombstone guard.
    expect(
      await phone.api.commitReceivedMediaInstant({
        id,
        mediaType: 'photo',
        durationMs: 0,
        checksumSha256: sha256Hex(jpeg),
        fileSizeBytes: jpeg.byteLength,
        note: '',
        moodTag: 'BIG_KISS',
        timeOfDayTag: 'Morning',
        createdAtMs: 1_700_000_000_000,
        receivedAt: 9_000,
      })
    ).toBe(false);
    expect(await phone.api.getMediaItemById(id)).toBeNull();
    expect(await fs.list('kisses')).toHaveLength(0);
  });

  test('DELETE_MOMENT and DELETE_CLIP frames validate strictly', () => {
    const id = randomUuidV4();
    expect(
      isValidControlFrame({ type: 'DELETE_MOMENT', v: WIRE_PROTOCOL_VERSION, id, deletedAt: 123 })
    ).toBe(true);
    expect(
      isValidControlFrame({ type: 'DELETE_CLIP', v: WIRE_PROTOCOL_VERSION, id, deletedAt: 123 })
    ).toBe(true);
    expect(isValidDeleteMoment({ type: 'DELETE_MOMENT', v: WIRE_PROTOCOL_VERSION, id, deletedAt: -1 })).toBe(
      false
    );
    expect(isValidDeleteClip({ type: 'DELETE_CLIP', v: WIRE_PROTOCOL_VERSION, id: 'bad', deletedAt: 1 })).toBe(
      false
    );
    expect(
      isValidDeleteMoment({
        type: 'DELETE_MOMENT',
        v: WIRE_PROTOCOL_VERSION,
        id,
        deletedAt: 1.5,
      })
    ).toBe(false);
  });
});
