// Phase 3 (V1.2): local photo/video vault + hardened .arsh keepsake parcels.
// Covers path confinement, format sniffing/size caps, SQLite v3 CRUD/rollback,
// PBKDF2/GCM header authentication, ZIP allowlist/bomb limits, and full/single
// parcel round-trips between two simulated phones.
import QuickCrypto from 'react-native-quick-crypto';
import { zipSync } from 'fflate';
import { openDatabaseAsync } from '../__mocks__/expo-sqlite';
import {
  createArshDbApi,
  type MediaItemRow,
} from '../src/storage/db';
import {
  MAX_MEDIA_FILE_BYTES,
  type ClipDirection,
  type MediaType,
  type MoodTag,
  type TimeOfDayTag,
} from '../src/types/models';
import {
  buildMediaFileName,
  buildMediaRelativePath,
  mediaTypeForExtension,
  normalizeMediaExtension,
  parseMediaFileName,
  parseMediaRelativePath,
  sniffMediaExtension,
  validateMediaImport,
} from '../src/utils/media';
import {
  DEFAULT_PARCEL_PBKDF2_ITERATIONS,
  MAX_PARCEL_MANIFEST_BYTES,
  PARCEL_MAGIC,
  PARCEL_MAGIC_BYTES,
  ParcelError,
  createParcel,
  decryptAndExtractParcel,
  deriveParcelKey,
  parseParcelHeader,
  type ParcelMediaMeta,
  type ParcelPayload,
  type ParcelPreset,
} from '../src/backup/parcel';
import {
  deleteMediaItem,
  exportMediaParcel,
  importLocalMediaBytes,
  importMediaParcel,
  updateMediaMetadata,
} from '../src/services/mediaVault';
import { randomUuidV4, sha256Hex } from '../src/utils/crypto';
import {
  freshFileStore,
  makeIsolatedFileStore,
  makePhone,
} from './helpers';

const Buf = QuickCrypto.Buffer;
const PASSWORD = 'correct-horse-battery';

const JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00,
  0x01, 0x00, 0x01, 0x00, 0x00,
]);
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44,
  0x52,
]);
const WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x04, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38,
  0x20,
]);
const MP4 = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x00,
  0x00,
]);
const WEBM = new Uint8Array([
  0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x00, 0x00, 0x00,
]);

function expectParcelError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ParcelError);
    expect((e as ParcelError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ParcelError(${code}) but nothing was thrown`);
}

function mediaItem(
  id: string,
  ext: 'jpg' | 'png' | 'webp' | 'mp4' | 'webm',
  bytes: Uint8Array,
  overrides: Partial<ParcelMediaMeta> = {}
): ParcelMediaMeta {
  const fileName = buildMediaFileName(id, ext);
  return {
    id,
    mediaType: mediaTypeForExtension(ext) as MediaType,
    senderOriginal: 'sent',
    entryName: buildMediaRelativePath(id, ext),
    extension: ext,
    fileName,
    fileSizeBytes: bytes.byteLength,
    checksumSha256: sha256Hex(bytes),
    durationMs: 0,
    note: '',
    moodTag: 'BIG_KISS',
    timeOfDayTag: 'Morning',
    isFavorite: 0,
    isClipLocked: 0,
    createdAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

function buildPayload(
  entries: Array<{
    ext: 'jpg' | 'png' | 'webp' | 'mp4' | 'webm';
    bytes: Uint8Array;
    meta?: Partial<ParcelMediaMeta>;
  }>,
  presets: ParcelPreset[] = [],
  kind: 'FULL_VAULT' | 'SINGLE_KISS' = 'FULL_VAULT'
): ParcelPayload {
  const items: ParcelMediaMeta[] = [];
  const files = new Map<string, Uint8Array>();
  for (const e of entries) {
    const id = randomUuidV4();
    const meta = mediaItem(id, e.ext, e.bytes, e.meta);
    items.push(meta);
    files.set(meta.entryName, e.bytes);
  }
  return {
    manifest: {
      version: 1,
      kind,
      exportedAt: 1_700_000_000_000,
      myName: 'A',
      partnerName: 'B',
      items,
      presets,
    },
    files,
  };
}

/** Encrypt arbitrary ZIP bytes as a structurally valid ARSHK1 parcel. */
function encryptZipAsParcel(
  zip: Uint8Array,
  password: string,
  opts: {
    iterations?: number;
    headerKind?: 'FULL_VAULT' | 'SINGLE_KISS';
    itemCount?: number;
    presetCount?: number;
  } = {}
): Uint8Array {
  const iterations = opts.iterations ?? 310_000;
  const saltHex = QuickCrypto.randomBytes(32).toString('hex');
  const ivHex = QuickCrypto.randomBytes(12).toString('hex');
  const key = QuickCrypto.pbkdf2Sync(
    Buf.from(password, 'utf8'),
    Buf.from(saltHex, 'hex'),
    iterations,
    32,
    'sha256'
  );
  const headerJson = new TextEncoder().encode(
    JSON.stringify({
      format: 'arsh-parcel',
      version: 1,
      kdf: 'PBKDF2-HMAC-SHA256',
      iterations,
      saltHex,
      ivHex,
      cipher: 'AES-256-GCM',
      createdAt: 1_700_000_000_000,
      kind: opts.headerKind ?? 'FULL_VAULT',
      itemCount: opts.itemCount ?? 0,
      presetCount: opts.presetCount ?? 0,
    })
  );
  const len = new Uint8Array(4);
  len[0] = (headerJson.byteLength >>> 24) & 0xff;
  len[1] = (headerJson.byteLength >>> 16) & 0xff;
  len[2] = (headerJson.byteLength >>> 8) & 0xff;
  len[3] = headerJson.byteLength & 0xff;
  const aad = new Uint8Array(PARCEL_MAGIC_BYTES.byteLength + 4 + headerJson.byteLength);
  aad.set(PARCEL_MAGIC_BYTES, 0);
  aad.set(len, PARCEL_MAGIC_BYTES.byteLength);
  aad.set(headerJson, PARCEL_MAGIC_BYTES.byteLength + 4);
  const cipher = QuickCrypto.createCipheriv('aes-256-gcm', key, Buf.from(ivHex, 'hex'));
  cipher.setAAD(Buf.from(aad));
  const encrypted = Buf.concat([cipher.update(Buf.from(zip)), cipher.final()]);
  const tag = cipher.getAuthTag();
  const out = new Uint8Array(aad.byteLength + encrypted.byteLength + tag.byteLength);
  out.set(aad, 0);
  out.set(encrypted, aad.byteLength);
  out.set(tag, aad.byteLength + encrypted.byteLength);
  return out;
}

function manifestZip(
  manifest: unknown,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    'manifest.json': new TextEncoder().encode(JSON.stringify(manifest)),
    ...extra,
  };
}

describe('Phase 3 media path confinement and format validation', () => {
  test('accepts only canonical kisses/kiss_<uuidv4>.<ext> paths', () => {
    const id = randomUuidV4();
    const parsed = parseMediaRelativePath(buildMediaRelativePath(id, 'jpeg'));
    expect(parsed).toEqual({
      id,
      fileName: `kiss_${id}.jpg`,
      extension: 'jpg',
      relativePath: `kisses/kiss_${id}.jpg`,
    });
    expect(normalizeMediaExtension('.JPEG')).toBe('jpg');
    expect(parseMediaFileName(`kiss_${id}.jpeg`, id)).toMatchObject({ extension: 'jpg' });

    const badIds = [
      `kisses/kiss_${id}.gif`,
      `kisses/kiss_${id}.jpg/extra`,
      `kisses/../kiss_${id}.jpg`,
      `kisses/./kiss_${id}.jpg`,
      `/kisses/kiss_${id}.jpg`,
      `kisses\\kiss_${id}.jpg`,
      `other/kiss_${id}.jpg`,
      `kiss_${id}.jpg`,
      `kisses/kiss_${id}.jpeg`,
      `kisses/kiss_${id.toUpperCase()}.JPG`,
      `kisses/kiss_${id.replace(/-4/, '-1')}.jpg`,
    ];
    for (const p of badIds) {
      expect(parseMediaRelativePath(p)).toBeNull();
    }
    expect(parseMediaRelativePath(`kisses/kiss_${id}.jpg`, randomUuidV4())).toBeNull();
  });

  test('sniffs allowlisted media magic and rejects spoofed/unknown bytes', () => {
    expect(sniffMediaExtension(JPEG)).toBe('jpg');
    expect(sniffMediaExtension(PNG)).toBe('png');
    expect(sniffMediaExtension(WEBP)).toBe('webp');
    expect(sniffMediaExtension(MP4)).toBe('mp4');
    expect(sniffMediaExtension(WEBM)).toBe('webm');
    expect(sniffMediaExtension(new TextEncoder().encode('not media'))).toBeNull();
    expect(sniffMediaExtension(new Uint8Array([0xff, 0xd8]))).toBeNull();

    const jpg = validateMediaImport(JPEG, {
      declaredFileName: 'photo.jpeg',
      declaredMimeType: 'image/jpeg',
      durationMs: 99_999_999,
      note: '  hello  ',
    });
    expect(jpg).toMatchObject({ extension: 'jpg', mediaType: 'photo', durationMs: 3_600_000, note: 'hello' });
    expect(() => validateMediaImport(JPEG, { declaredFileName: 'photo.png' })).toThrow(
      'MEDIA_TYPE_MISMATCH'
    );
    expect(() => validateMediaImport(JPEG, { declaredMimeType: 'video/mp4' })).toThrow(
      'MEDIA_TYPE_MISMATCH'
    );
    expect(() => validateMediaImport(new Uint8Array(0))).toThrow('EMPTY_MEDIA_FILE');
    expect(() => validateMediaImport(new Uint8Array(32))).toThrow('UNSUPPORTED_MEDIA_FORMAT');
    expect(() => validateMediaImport(new Uint8Array(MAX_MEDIA_FILE_BYTES + 1))).toThrow(
      'MEDIA_FILE_TOO_LARGE'
    );
  });
});

describe('Phase 3 local media vault service + SQLite v3 behavior', () => {
  test('imports, stores under kisses, updates personal metadata without manifest bump, and deletes', async () => {
    const fs = freshFileStore();
    const phone = await makePhone('A');
    const genBefore = await phone.api.getManifestGen();

    const row = await importLocalMediaBytes(fs, phone.api, JPEG, {
      declaredFileName: 'photo.jpg',
      note: 'sunset',
      moodTag: 'FOREVER',
      timeOfDayTag: 'Evening',
      durationMs: 0,
      isFavorite: true,
      createdAtMs: 1_700_000_000_000,
    });
    expect(row.file_name).toBe(`kiss_${row.id}.jpg`);
    expect(row.media_type).toBe('photo');
    expect(row.checksum_sha256).toBe(sha256Hex(JPEG));
    expect(row.note).toBe('sunset');
    expect(row.mood_tag).toBe('FOREVER');
    expect(row.time_of_day_tag).toBe('Evening');
    expect(row.is_favorite).toBe(1);
    expect(await fs.exists('kisses', row.file_name)).toBe(true);
    expect(await fs.readBytes('kisses', row.file_name)).toEqual(JPEG);
    expect(await phone.api.getMediaStorageBytes()).toBe(JPEG.byteLength);

    const updated = await updateMediaMetadata(phone.api, row.id, {
      note: 'updated',
      moodTag: 'MISSING_YOU' as MoodTag,
      timeOfDayTag: 'Late Night' as TimeOfDayTag,
      isFavorite: false,
      isClipLocked: true,
    });
    expect(updated).toMatchObject({
      note: 'updated',
      mood_tag: 'BIG_KISS',
      is_clip_locked: 1,
      is_favorite: 0,
    });
    expect(await phone.api.getManifestGen()).toBe(genBefore);
    expect(await phone.api.getMediaItemById(row.id)).not.toBeNull();

    expect(await deleteMediaItem(fs, phone.api, row.id)).toBe(true);
    expect(await phone.api.getMediaItemById(row.id)).toBeNull();
    expect(await fs.exists('kisses', row.file_name)).toBe(false);
    expect(await phone.api.getMediaStorageBytes()).toBe(0);
    expect(await phone.api.getManifestGen()).toBe(genBefore);
  });

  test('rejects spoofed files and leaves no orphaned blob or DB row', async () => {
    const fs = freshFileStore();
    const phone = await makePhone('A');
    await expect(
      importLocalMediaBytes(fs, phone.api, PNG, { declaredFileName: 'fake.jpg' })
    ).rejects.toThrow('MEDIA_TYPE_MISMATCH');
    await expect(
      importLocalMediaBytes(fs, phone.api, new TextEncoder().encode('not media'))
    ).rejects.toThrow('UNSUPPORTED_MEDIA_FORMAT');
    expect(await fs.list('kisses')).toEqual([]);
    expect(await phone.api.getAllMediaItems()).toEqual([]);
  });

  test('video metadata and extension agreement are validated at the DB boundary', async () => {
    const raw = await openDatabaseAsync(':memory:');
    const api = await createArshDbApi(raw as never);
    const id = randomUuidV4();
    await expect(
      api.insertMediaItem({
        id,
        mediaType: 'video',
        direction: 'sent',
        fileName: `kiss_${id}.jpg`,
        fileSizeBytes: 10,
        checksumSha256: 'a'.repeat(64),
        durationMs: 0,
        createdAtMs: 1,
      })
    ).rejects.toThrow('INVALID_MEDIA_TYPE');
    await expect(
      api.insertMediaItem({
        id,
        mediaType: 'photo',
        direction: 'sent',
        fileName: `kiss_${id}.jpeg`,
        fileSizeBytes: 10,
        checksumSha256: 'a'.repeat(64),
        durationMs: 0,
        createdAtMs: 1,
      })
    ).rejects.toThrow('INVALID_MEDIA_FILE_NAME');
    await expect(
      api.insertMediaItem({
        id,
        mediaType: 'photo',
        direction: 'sent',
        fileName: `../kiss_${id}.jpg`,
        fileSizeBytes: 10,
        checksumSha256: 'a'.repeat(64),
        durationMs: 0,
        createdAtMs: 1,
      })
    ).rejects.toThrow('INVALID_MEDIA_FILE_NAME');

    const video = await api.insertMediaItem({
      id,
      mediaType: 'video',
      direction: 'received',
      fileName: `kiss_${id}.mp4`,
      fileSizeBytes: 16,
      checksumSha256: sha256Hex(MP4),
      durationMs: 5_000,
      note: 'clip',
      createdAtMs: 1_700_000_000_000,
    });
    expect(video.media_type).toBe('video');
    expect(video.file_name).toBe(`kiss_${id}.mp4`);
  });

  test('clearLocalJar wipes kisses files and media rows too', async () => {
    const fs = freshFileStore();
    const phone = await makePhone('A');
    const row = await importLocalMediaBytes(fs, phone.api, MP4, { durationMs: 3000 });
    expect(await phone.api.getAllMediaItems()).toHaveLength(1);
    await phone.api.clearLocalJar(fs);
    expect(await phone.api.getAllMediaItems()).toEqual([]);
    expect(await fs.list('kisses')).toEqual([]);
    expect(await fs.exists('kisses', row.file_name)).toBe(false);
  });
});

describe('Phase 3 parcel crypto (ARSHK1) hardening', () => {
  test('default KDF is PBKDF2-HMAC-SHA256 600k with AAD-authenticated header', () => {
    const payload = buildPayload([{ ext: 'jpg', bytes: JPEG }], [], 'FULL_VAULT');
    const raw = createParcel(payload, PASSWORD);
    const magic = new TextDecoder().decode(raw.subarray(0, PARCEL_MAGIC_BYTES.byteLength));
    expect(magic).toBe(PARCEL_MAGIC);
    expect(magic).toBe('ARSHK1');
    const parsed = parseParcelHeader(raw);
    expect(parsed.header).toMatchObject({
      format: 'arsh-parcel',
      version: 1,
      kdf: 'PBKDF2-HMAC-SHA256',
      cipher: 'AES-256-GCM',
      iterations: DEFAULT_PARCEL_PBKDF2_ITERATIONS,
      kind: 'FULL_VAULT',
      itemCount: 1,
      presetCount: 0,
    });
    expect(DEFAULT_PARCEL_PBKDF2_ITERATIONS).toBe(600_000);
  });

  test('password floor is 10 chars for create and open', () => {
    const payload = buildPayload([{ ext: 'jpg', bytes: JPEG }]);
    expectParcelError(() => createParcel(payload, '123456789'), 'PASSWORD_TOO_SHORT');
    const raw = createParcel(payload, PASSWORD, { iterations: 310_000 });
    expectParcelError(
      () => decryptAndExtractParcel(raw, '123456789', 1024 * 1024 * 1024),
      'PASSWORD_TOO_SHORT'
    );
  });

  test('rejects KDF iterations below 310k or above 2M before decryption', () => {
    const manifest = {
      version: 1,
      kind: 'FULL_VAULT',
      exportedAt: 1,
      myName: 'A',
      partnerName: 'B',
      items: [],
      presets: [],
    };
    const low = encryptZipAsParcel(
      zipSync(manifestZip(manifest) as never),
      PASSWORD,
      { iterations: 100_000 }
    );
    expectParcelError(() => parseParcelHeader(low), 'UNSUPPORTED_KDF_PARAMS');
    expectParcelError(
      () => decryptAndExtractParcel(low, PASSWORD, 1024 * 1024 * 1024),
      'UNSUPPORTED_KDF_PARAMS'
    );
    const high = encryptZipAsParcel(
      zipSync(manifestZip(manifest) as never),
      PASSWORD,
      { iterations: 2_000_001 }
    );
    expectParcelError(() => parseParcelHeader(high), 'UNSUPPORTED_KDF_PARAMS');
    expectParcelError(() => deriveParcelKey(PASSWORD, '00'.repeat(32), 309_999), 'UNSUPPORTED_KDF_PARAMS');
    expectParcelError(() => deriveParcelKey(PASSWORD, '00'.repeat(32), 2_000_001), 'UNSUPPORTED_KDF_PARAMS');
  });

  test('tampering header metadata or ciphertext fails AES-GCM authentication', () => {
    const raw = createParcel(buildPayload([{ ext: 'jpg', bytes: JPEG }]), PASSWORD, {
      iterations: 310_000,
    });
    const headerText = new TextDecoder().decode(raw.subarray(10, 240));
    const createdIdx = headerText.indexOf('"createdAt":') + '"createdAt":'.length;

    const tamperedHeader = new Uint8Array(raw);
    const digit = String.fromCharCode(tamperedHeader[10 + createdIdx]);
    tamperedHeader[10 + createdIdx] = (digit === '1' ? '2' : '1').charCodeAt(0);
    expectParcelError(
      () => decryptAndExtractParcel(tamperedHeader, PASSWORD, 1024 * 1024 * 1024),
      'DECRYPTION_FAILED'
    );

    const tamperedBody = new Uint8Array(raw);
    tamperedBody[tamperedBody.byteLength - 30] ^= 0x01;
    expectParcelError(
      () => decryptAndExtractParcel(tamperedBody, PASSWORD, 1024 * 1024 * 1024),
      'DECRYPTION_FAILED'
    );

    const wrongPassword = new Uint8Array(raw);
    expectParcelError(
      () => decryptAndExtractParcel(wrongPassword, 'wrong-password-123', 1024 * 1024 * 1024),
      'DECRYPTION_FAILED'
    );
  });

  test('magic, header bounds and header/manifest mismatches are rejected', () => {
    const raw = createParcel(buildPayload([{ ext: 'jpg', bytes: JPEG }]), PASSWORD, {
      iterations: 310_000,
    });
    const badMagic = new Uint8Array(raw);
    badMagic[0] = 0x42;
    expectParcelError(() => parseParcelHeader(badMagic), 'INVALID_MAGIC');

    const badLen = new Uint8Array(raw);
    badLen[6] = 0x7f;
    badLen[7] = 0xff;
    badLen[8] = 0xff;
    badLen[9] = 0xff;
    expectParcelError(() => parseParcelHeader(badLen), 'INVALID_HEADER');
    expectParcelError(() => parseParcelHeader(new Uint8Array(20)), 'INVALID_MAGIC');

    const manifest = {
      version: 1,
      kind: 'FULL_VAULT',
      exportedAt: 1,
      myName: 'A',
      partnerName: 'B',
      items: [],
      presets: [],
    };
    const mismatch = encryptZipAsParcel(
      zipSync(manifestZip(manifest) as never),
      PASSWORD,
      { headerKind: 'SINGLE_KISS' }
    );
    expectParcelError(
      () => decryptAndExtractParcel(mismatch, PASSWORD, 1024 * 1024 * 1024),
      'INVALID_MANIFEST'
    );
  });
});

describe('Phase 3 parcel ZIP allowlist, traversal and bomb limits', () => {
  const emptyManifest = {
    version: 1,
    kind: 'FULL_VAULT',
    exportedAt: 1,
    myName: 'A',
    partnerName: 'B',
    items: [],
    presets: [],
  };

  test('rejects traversal, unknown entries, symlinks and unreferenced media', () => {
    const traversal = encryptZipAsParcel(
      zipSync({
        ...manifestZip(emptyManifest),
        '../evil.jpg': JPEG,
      } as never),
      PASSWORD
    );
    expectParcelError(
      () => decryptAndExtractParcel(traversal, PASSWORD, 1024 * 1024 * 1024),
      'UNSAFE_ZIP_ENTRY'
    );

    const unknown = encryptZipAsParcel(
      zipSync({ ...manifestZip(emptyManifest), 'secrets.txt': JPEG } as never),
      PASSWORD
    );
    expectParcelError(
      () => decryptAndExtractParcel(unknown, PASSWORD, 1024 * 1024 * 1024),
      'UNSAFE_ZIP_ENTRY'
    );

    const id = randomUuidV4();
    const symlink = encryptZipAsParcel(
      zipSync({
        ...manifestZip(emptyManifest),
        [`kisses/kiss_${id}.jpg`]: [
          JPEG,
          { os: 3, attrs: (0o120777 * 0x10000) >>> 0 },
        ],
      } as never),
      PASSWORD
    );
    expectParcelError(
      () => decryptAndExtractParcel(symlink, PASSWORD, 1024 * 1024 * 1024),
      'UNSAFE_ZIP_ENTRY'
    );

    const unreferenced = encryptZipAsParcel(
      zipSync({
        ...manifestZip(emptyManifest),
        [`kisses/kiss_${id}.jpg`]: JPEG,
      } as never),
      PASSWORD
    );
    expectParcelError(
      () => decryptAndExtractParcel(unreferenced, PASSWORD, 1024 * 1024 * 1024),
      'UNSAFE_ZIP_ENTRY'
    );
  });

  test('rejects missing entries, extension spoofing, checksum and size mismatches', () => {
    const missingId = randomUuidV4();
    const missingMeta = mediaItem(missingId, 'jpg', JPEG);
    const missingManifest = {
      ...emptyManifest,
      items: [missingMeta],
    };
    const missing = encryptZipAsParcel(
      zipSync(manifestZip(missingManifest) as never),
      PASSWORD,
      { itemCount: 1 }
    );
    expectParcelError(
      () => decryptAndExtractParcel(missing, PASSWORD, 1024 * 1024 * 1024),
      'MISSING_REQUIRED_ENTRY'
    );

    const spoofId = randomUuidV4();
    const spoofMeta = mediaItem(spoofId, 'jpg', JPEG);
    // Metadata claims JPEG magic/checksum of PNG bytes under a .jpg name.
    spoofMeta.checksumSha256 = sha256Hex(PNG);
    spoofMeta.fileSizeBytes = PNG.byteLength;
    const spoofManifest = { ...emptyManifest, items: [spoofMeta] };
    const spoof = encryptZipAsParcel(
      zipSync(
        manifestZip(spoofManifest, {
          [spoofMeta.entryName]: PNG,
        }) as never
      ),
      PASSWORD,
      { itemCount: 1 }
    );
    expectParcelError(
      () => decryptAndExtractParcel(spoof, PASSWORD, 1024 * 1024 * 1024),
      'UNSUPPORTED_MEDIA'
    );

    const badSumId = randomUuidV4();
    const badSumMeta = mediaItem(badSumId, 'jpg', JPEG, {
      checksumSha256: '0'.repeat(64),
    });
    const badSumManifest = { ...emptyManifest, items: [badSumMeta] };
    const badSum = encryptZipAsParcel(
      zipSync(
        manifestZip(badSumManifest, {
          [badSumMeta.entryName]: JPEG,
        }) as never
      ),
      PASSWORD,
      { itemCount: 1 }
    );
    expectParcelError(
      () => decryptAndExtractParcel(badSum, PASSWORD, 1024 * 1024 * 1024),
      'CHECKSUM_MISMATCH'
    );

    const badSizeId = randomUuidV4();
    const badSizeMeta = mediaItem(badSizeId, 'jpg', JPEG, {
      fileSizeBytes: JPEG.byteLength + 1,
    });
    const badSizeManifest = { ...emptyManifest, items: [badSizeMeta] };
    const badSize = encryptZipAsParcel(
      zipSync(
        manifestZip(badSizeManifest, {
          [badSizeMeta.entryName]: JPEG,
        }) as never
      ),
      PASSWORD,
      { itemCount: 1 }
    );
    expectParcelError(
      () => decryptAndExtractParcel(badSize, PASSWORD, 1024 * 1024 * 1024),
      'SIZE_MISMATCH'
    );
  });

  test('rejects duplicate media ids, entry-count/size caps and disk-space bombs', () => {
    const id = randomUuidV4();
    const meta = mediaItem(id, 'jpg', JPEG);
    const duplicateManifest = { ...emptyManifest, items: [meta, meta] };
    const duplicate = encryptZipAsParcel(
      zipSync(
        manifestZip(duplicateManifest, {
          [meta.entryName]: JPEG,
        }) as never
      ),
      PASSWORD,
      { itemCount: 2 }
    );
    expectParcelError(
      () => decryptAndExtractParcel(duplicate, PASSWORD, 1024 * 1024 * 1024),
      'UNSAFE_ZIP_ENTRY'
    );

    const hugeManifest = encryptZipAsParcel(
      zipSync({
        'manifest.json': new Uint8Array(MAX_PARCEL_MANIFEST_BYTES + 1).fill(0x20),
      } as never),
      PASSWORD
    );
    expectParcelError(
      () => decryptAndExtractParcel(hugeManifest, PASSWORD, 1024 * 1024 * 1024),
      'ENTRY_TOO_LARGE'
    );

    const valid = encryptZipAsParcel(
      zipSync(manifestZip(emptyManifest) as never),
      PASSWORD
    );
    // 50 MB reserve + tiny headroom: declared manifest bytes exceed the cap.
    expectParcelError(
      () => decryptAndExtractParcel(valid, PASSWORD, 50 * 1024 * 1024 + 16),
      'ZIP_BOMB_LIMIT'
    );
  });
});

describe('Phase 3 parcel export/import round-trips', () => {
  test('full vault parcel preserves media metadata, files, presets and skips duplicates', async () => {
    const fsA = freshFileStore();
    const phoneA = await makePhone('A');
    const preset: ParcelPreset = {
      title: 'Cozy Night',
      includeVoice: true,
      includeVideo: true,
      includePhoto: true,
      favoritesOnly: true,
      partnerOnly: false,
      moodFilterCsv: 'GOODNIGHT,BIG_KISS',
      shuffle: true,
      photoDurationSec: 6,
      audioPauseSec: 3,
    };
    await phoneA.api.createMixPreset({
      title: preset.title,
      includeVoice: true,
      includeVideo: true,
      includePhoto: true,
      favoritesOnly: true,
      partnerOnly: false,
      moodFilters: ['GOODNIGHT', 'BIG_KISS'],
      shuffle: true,
      photoDurationSec: 6,
      audioPauseSec: 3,
      createdAtMs: 100,
    });

    const photo = await importLocalMediaBytes(fsA, phoneA.api, JPEG, {
      note: 'beach',
      moodTag: 'FOREVER',
      timeOfDayTag: 'Evening',
      isFavorite: true,
      isClipLocked: true,
      createdAtMs: 1_700_000_000_000,
    });
    const video = await importLocalMediaBytes(fsA, phoneA.api, MP4, {
      durationMs: 4_200,
      direction: 'received',
      moodTag: 'GIGGLES',
      createdAtMs: 1_700_000_001_000,
    });

    const exported = await exportMediaParcel(fsA, phoneA.api, {
      kind: 'FULL_VAULT',
      password: PASSWORD,
      myName: 'A',
      partnerName: 'B',
      iterations: 310_000,
      now: 1_700_000_002_000,
    });
    expect(exported.fileName).toMatch(/^keepsake_vault_.*\.arsh$/);
    expect(exported.itemCount).toBe(2);
    const header = parseParcelHeader(exported.bytes).header;
    expect(header).toMatchObject({ kind: 'FULL_VAULT', itemCount: 2, presetCount: 1 });

    const phoneB = await makePhone('B');
    const { fs: fsB } = makeIsolatedFileStore();
    const imported = await importMediaParcel(fsB, phoneB.api, exported.bytes, PASSWORD, {
      now: 1_700_000_003_000,
    });
    expect(imported).toMatchObject({
      kind: 'FULL_VAULT',
      importedCount: 2,
      skippedDuplicates: 0,
      importedPresets: 1,
    });
    const rowsB = await phoneB.api.getAllMediaItems();
    expect(rowsB).toHaveLength(2);
    const photoB = rowsB.find((r) => r.id === photo.id) as MediaItemRow;
    expect(photoB).toMatchObject({
      media_type: 'photo',
      direction: 'sent',
      note: 'beach',
      mood_tag: 'FOREVER',
      time_of_day_tag: 'Evening',
      is_favorite: 1,
      is_clip_locked: 1,
      checksum_sha256: photo.checksum_sha256,
    });
    expect(await fsB.readBytes('kisses', photoB.file_name)).toEqual(JPEG);
    const videoB = rowsB.find((r) => r.id === video.id) as MediaItemRow;
    expect(videoB).toMatchObject({
      media_type: 'video',
      direction: 'received',
      duration_ms: 4_200,
      mood_tag: 'GIGGLES',
    });
    expect(await fsB.readBytes('kisses', videoB.file_name)).toEqual(MP4);
    const presetsB = await phoneB.api.getMixPresets();
    expect(presetsB).toHaveLength(1);
    expect(presetsB[0]).toMatchObject({
      title: 'Cozy Night',
      include_photo: 1,
      mood_filter_csv: 'GOODNIGHT,BIG_KISS',
      photo_duration_sec: 6,
      audio_pause_sec: 3,
    });

    // Re-opening the same parcel skips existing media ids and duplicate presets.
    const again = await importMediaParcel(fsB, phoneB.api, exported.bytes, PASSWORD);
    expect(again).toMatchObject({
      importedCount: 0,
      skippedDuplicates: 2,
      importedPresets: 0,
    });
    expect(await phoneB.api.getAllMediaItems()).toHaveLength(2);
    expect(await phoneB.api.getMixPresets()).toHaveLength(1);
  });

  test('single kiss parcel imports as received regardless of sender direction', async () => {
    const fsA = freshFileStore();
    const phoneA = await makePhone('A');
    const video = await importLocalMediaBytes(fsA, phoneA.api, WEBM, {
      durationMs: 1500,
      note: 'wave',
      createdAtMs: 1_700_000_000_000,
    });
    const exported = await exportMediaParcel(fsA, phoneA.api, {
      kind: 'SINGLE_KISS',
      ids: [video.id],
      password: PASSWORD,
      myName: 'A',
      partnerName: 'B',
      iterations: 310_000,
    });
    expect(exported.fileName).toMatch(/^kiss_[0-9a-f]{8}\.arsh$/);
    expect(exported.itemCount).toBe(1);

    const phoneB = await makePhone('B');
    const { fs: fsB } = makeIsolatedFileStore();
    const res = await importMediaParcel(fsB, phoneB.api, exported.bytes, PASSWORD);
    expect(res).toMatchObject({
      kind: 'SINGLE_KISS',
      importedCount: 1,
      importedPresets: 0,
    });
    const row = await phoneB.api.getMediaItemById(video.id);
    expect(row).toMatchObject({
      direction: 'received',
      media_type: 'video',
      note: 'wave',
      mood_tag: 'BIG_KISS',
    });
    expect(await fsB.readBytes('kisses', row!.file_name)).toEqual(WEBM);
  });

  test('wrong password and malformed selection leave the target vault untouched', async () => {
    const fsA = freshFileStore();
    const phoneA = await makePhone('A');
    const photo = await importLocalMediaBytes(fsA, phoneA.api, PNG, {
      createdAtMs: 1_700_000_000_000,
    });
    await expect(
      exportMediaParcel(fsA, phoneA.api, {
        kind: 'SINGLE_KISS',
        ids: [],
        password: PASSWORD,
        myName: 'A',
        partnerName: 'B',
        iterations: 310_000,
      })
    ).rejects.toThrow('INVALID_MEDIA_SELECTION');
    await expect(
      exportMediaParcel(fsA, phoneA.api, {
        kind: 'SINGLE_KISS',
        ids: [photo.id],
        password: 'short',
        myName: 'A',
        partnerName: 'B',
      })
    ).rejects.toMatchObject({ code: 'PASSWORD_TOO_SHORT' });

    const exported = await exportMediaParcel(fsA, phoneA.api, {
      kind: 'FULL_VAULT',
      password: PASSWORD,
      myName: 'A',
      partnerName: 'B',
      iterations: 310_000,
    });
    const phoneB = await makePhone('B');
    const { fs: fsB } = makeIsolatedFileStore();
    await expect(
      importMediaParcel(fsB, phoneB.api, exported.bytes, 'not-the-password')
    ).rejects.toMatchObject({ code: 'DECRYPTION_FAILED' });
    expect(await phoneB.api.getAllMediaItems()).toEqual([]);
    expect(await fsB.list('kisses')).toEqual([]);
  });

  test('partial import failure rolls back already-written rows and files', async () => {
    const payload = buildPayload([
      { ext: 'jpg', bytes: JPEG },
      { ext: 'png', bytes: PNG },
    ]);
    const raw = createParcel(payload, PASSWORD, { iterations: 310_000 });
    const phone = await makePhone('B');
    const { fs } = makeIsolatedFileStore();
    const failingId = payload.manifest.items[1].id;
    await phone.api.raw.execAsync(
      `CREATE TRIGGER fail_second BEFORE INSERT ON media_items
       WHEN NEW.id = '${failingId}'
       BEGIN SELECT RAISE(ABORT, 'boom'); END;`
    );
    await expect(importMediaParcel(fs, phone.api, raw, PASSWORD)).rejects.toThrow();
    expect(await phone.api.getAllMediaItems()).toEqual([]);
    expect(await fs.list('kisses')).toEqual([]);
  });
});
