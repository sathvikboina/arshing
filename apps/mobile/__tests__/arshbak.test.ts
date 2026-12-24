// Phase 3 Tests AB–AE: .arshbak container tamper resistance, KDF downgrade
// rejection, ZIP allowlist/path traversal/symlink rejection, and bomb limits.
import QuickCrypto from 'react-native-quick-crypto';
import { zipSync } from 'fflate';
import {
  ARSHBAK_MAGIC_BYTES,
  ArshbakError,
  DEFAULT_PBKDF2_ITERATIONS,
  benchmarkPbkdf2,
  createArshbak,
  decryptAndExtractArshbak,
  parseArshbakHeader,
  type BackupPayload,
} from '../src/backup/arshbak';
import { restoreFromArshbak } from '../src/services/restore';
import { makeIsolatedFileStore, makePhone } from './helpers';
import { randomUuidV4, sha256Hex } from '../src/utils/crypto';

const Buf = QuickCrypto.Buffer;

function samplePayload(overrides: Partial<BackupPayload> = {}): BackupPayload {
  const id = randomUuidV4();
  const audio = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
  return {
    manifest: {
      version: 1,
      exportedAt: 1_700_000_000_000,
      myName: 'Me',
      partnerName: 'Partner',
      pairingVersion: 1,
    },
    clips: [
      {
        id,
        direction: 'sent',
        audio_state: 'present',
        file_size_bytes: audio.byteLength,
        duration_ms: 4_000,
        checksum_sha256: sha256Hex(audio),
        context_tag: 'Evening',
        memory_note: null,
        created_at: 1_700_000_000_000,
        delivered_at: 1_700_000_001_000,
        received_at: null,
        is_favorite: 0,
        played_count: 0,
        last_played_at: null,
      },
    ],
    tombstones: [{ id: randomUuidV4(), deleted_at: 1_700_000_002_000 }],
    audioFiles: new Map([[id, audio]]),
    ...overrides,
  };
}

/** Encrypts an arbitrary ZIP as a structurally valid ARSH1 container. */
function encryptZipAsArshbak(
  zip: Uint8Array,
  password: string,
  opts: { iterations?: number; saltHex?: string; ivHex?: string } = {}
): Uint8Array {
  const iterations = opts.iterations ?? 310_000;
  const saltHex = opts.saltHex ?? QuickCrypto.randomBytes(32).toString('hex');
  const ivHex = opts.ivHex ?? QuickCrypto.randomBytes(12).toString('hex');
  const key = QuickCrypto.pbkdf2Sync(
    Buf.from(password, 'utf8'),
    Buf.from(saltHex, 'hex'),
    iterations,
    32,
    'sha256'
  );
  const headerJson = new TextEncoder().encode(
    JSON.stringify({
      format: 'arshbak',
      version: 1,
      kdf: 'PBKDF2-HMAC-SHA256',
      iterations,
      saltHex,
      ivHex,
      cipher: 'AES-256-GCM',
      createdAt: 1_700_000_000_000,
      clipCount: 0,
      tombstoneCount: 0,
      hasLedgerSplit: false,
    })
  );
  const len = new Uint8Array(4);
  len[0] = (headerJson.byteLength >>> 24) & 0xff;
  len[1] = (headerJson.byteLength >>> 16) & 0xff;
  len[2] = (headerJson.byteLength >>> 8) & 0xff;
  len[3] = headerJson.byteLength & 0xff;
  const aad = new Uint8Array(9 + headerJson.byteLength);
  aad.set(ARSHBAK_MAGIC_BYTES, 0);
  aad.set(len, 5);
  aad.set(headerJson, 9);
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

function baseZipEntries(): Record<string, Uint8Array> {
  const enc = new TextEncoder();
  return {
    'manifest.json': enc.encode(
      JSON.stringify({
        version: 1,
        exportedAt: 1,
        myName: 'Me',
        partnerName: 'Partner',
        pairingVersion: 1,
      })
    ),
    'clips.json': enc.encode('[]'),
    'tombstones.json': enc.encode('[]'),
  };
}

function expectArshbakError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ArshbakError);
    expect((e as ArshbakError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ArshbakError(${code}) but nothing was thrown`);
}

const PASSWORD = 'correct-horse-battery';

describe('AB: backup tampering', () => {
  test('round-trip succeeds with 310k iterations floor', () => {
    const payload = samplePayload();
    const raw = createArshbak(payload, PASSWORD, { iterations: 310_000 });
    const { payload: out } = decryptAndExtractArshbak(raw, PASSWORD, 1024 * 1024 * 1024);
    expect(out.clips).toEqual(payload.clips);
    expect(out.tombstones).toEqual(payload.tombstones);
    const audioId = [...payload.audioFiles.keys()][0];
    expect(Array.from(out.audioFiles.get(audioId) ?? [])).toEqual(
      Array.from(payload.audioFiles.get(audioId) ?? [])
    );
  });

  test('flipping one byte in header AAD fails AES-GCM authentication', () => {
    const raw = createArshbak(samplePayload(), PASSWORD, { iterations: 310_000 });
    const tampered = new Uint8Array(raw);
    const headerText = new TextDecoder().decode(tampered.subarray(9, 120));
    const saltIdx = headerText.indexOf('"saltHex":"') + '"saltHex":"'.length;
    const original = String.fromCharCode(tampered[9 + saltIdx]);
    tampered[9 + saltIdx] = original === 'a' ? 0x62 : 0x61; // valid hex, altered AAD
    expectArshbakError(
      () => decryptAndExtractArshbak(tampered, PASSWORD, 1024 * 1024 * 1024),
      'DECRYPTION_FAILED'
    );
  });

  test('flipping one byte in ciphertext fails authentication', () => {
    const raw = createArshbak(samplePayload(), PASSWORD, { iterations: 310_000 });
    const tampered = new Uint8Array(raw);
    tampered[tampered.byteLength - 32] ^= 0x01;
    expectArshbakError(
      () => decryptAndExtractArshbak(tampered, PASSWORD, 1024 * 1024 * 1024),
      'DECRYPTION_FAILED'
    );
  });

  test('tampered restore commits zero staging files and leaves Vault untouched', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const raw = createArshbak(samplePayload(), PASSWORD, { iterations: 310_000 });
    const tampered = new Uint8Array(raw);
    tampered[tampered.byteLength - 20] ^= 0xff;
    await expect(restoreFromArshbak(fs, phone.api, tampered, PASSWORD)).rejects.toMatchObject({
      code: 'DECRYPTION_FAILED',
    });
    expect(await fs.list('restore_staging')).toHaveLength(0);
    expect(await fs.list('vault')).toHaveLength(0);
  });

  test('password shorter than 10 chars is rejected', () => {
    expectArshbakError(() => createArshbak(samplePayload(), 'short'), 'PASSWORD_TOO_SHORT');
  });
});

describe('AC: KDF downgrade', () => {
  test('100,000 iterations is rejected with UNSUPPORTED_KDF_PARAMS before decryption', () => {
    const zip = zipSync(baseZipEntries());
    const raw = encryptZipAsArshbak(zip, PASSWORD, { iterations: 100_000 });
    expectArshbakError(() => parseArshbakHeader(raw), 'UNSUPPORTED_KDF_PARAMS');
    expectArshbakError(
      () => decryptAndExtractArshbak(raw, PASSWORD, 1024 * 1024 * 1024),
      'UNSUPPORTED_KDF_PARAMS'
    );
  });

  test('restore rejects downgraded KDF with zero staging', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const zip = zipSync(baseZipEntries());
    const raw = encryptZipAsArshbak(zip, PASSWORD, { iterations: 100_000 });
    await expect(restoreFromArshbak(fs, phone.api, raw, PASSWORD)).rejects.toMatchObject({
      code: 'UNSUPPORTED_KDF_PARAMS',
    });
    expect(await fs.list('restore_staging')).toHaveLength(0);
  });

  test('iterations above 2,000,000 are rejected too', () => {
    const zip = zipSync(baseZipEntries());
    const raw = encryptZipAsArshbak(zip, PASSWORD, { iterations: 2_000_001 });
    expectArshbakError(() => parseArshbakHeader(raw), 'UNSUPPORTED_KDF_PARAMS');
  });
});

describe('AD: ZIP path traversal and symlink rejection', () => {
  test('../evil.m4a is rejected and restore staging wiped', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore();
    const entries = baseZipEntries();
    entries['../evil.m4a'] = new Uint8Array([1, 2, 3]);
    const raw = encryptZipAsArshbak(zipSync(entries), PASSWORD);
    expectArshbakError(
      () => decryptAndExtractArshbak(raw, PASSWORD, 1024 * 1024 * 1024),
      'UNSAFE_ZIP_ENTRY'
    );
    await expect(restoreFromArshbak(fs, phone.api, raw, PASSWORD)).rejects.toMatchObject({
      code: 'UNSAFE_ZIP_ENTRY',
    });
    expect(await fs.list('restore_staging')).toHaveLength(0);
    expect(await fs.list('vault')).toHaveLength(0);
  });

  test('symlink entry (POSIX 0o120000 mode bits) is rejected', () => {
    const entries = baseZipEntries();
    const id = randomUuidV4();
    entries[`audio/${id}.m4a`] = [
      new Uint8Array([1, 2, 3]),
      { os: 3, attrs: (0o120777 * 0x10000) >>> 0 },
    ];
    const raw = encryptZipAsArshbak(zipSync(entries), PASSWORD);
    expectArshbakError(
      () => decryptAndExtractArshbak(raw, PASSWORD, 1024 * 1024 * 1024),
      'UNSAFE_ZIP_ENTRY'
    );
  });

  test('unknown entry names are rejected by the allowlist', () => {
    const entries = baseZipEntries();
    entries['secrets.txt'] = new TextEncoder().encode('nope');
    const raw = encryptZipAsArshbak(zipSync(entries), PASSWORD);
    expectArshbakError(
      () => decryptAndExtractArshbak(raw, PASSWORD, 1024 * 1024 * 1024),
      'UNSAFE_ZIP_ENTRY'
    );
  });
});

describe('AE: ZIP bomb and streaming limits', () => {
  test('audio entry larger than 262,144 bytes is rejected', () => {
    const entries = baseZipEntries();
    const id = randomUuidV4();
    entries[`audio/${id}.m4a`] = new Uint8Array(262_145);
    const raw = encryptZipAsArshbak(zipSync(entries, { level: 1 }), PASSWORD);
    expectArshbakError(
      () => decryptAndExtractArshbak(raw, PASSWORD, 1024 * 1024 * 1024),
      'ENTRY_TOO_LARGE'
    );
  });

  test('total decompressed cap respects freeDisk - 50 MB reserve', () => {
    const entries = baseZipEntries();
    const raw = encryptZipAsArshbak(zipSync(entries), PASSWORD);
    // 50 MB reserve + tiny headroom: declared JSON bytes exceed the cap.
    expectArshbakError(
      () => decryptAndExtractArshbak(raw, PASSWORD, 50 * 1024 * 1024 + 16),
      'ZIP_BOMB_LIMIT'
    );
  });

  test('restore with insufficient free disk aborts before staging journal', async () => {
    const phone = await makePhone('Phone');
    const { fs } = makeIsolatedFileStore(10 * 1024 * 1024);
    const raw = createArshbak(samplePayload(), PASSWORD, { iterations: 310_000 });
    await expect(restoreFromArshbak(fs, phone.api, raw, PASSWORD)).rejects.toMatchObject({
      code: 'ZIP_BOMB_LIMIT',
    });
    expect(await fs.list('restore_staging')).toHaveLength(0);
  });

  test('missing required metadata entry is rejected', () => {
    const entries = baseZipEntries();
    delete entries['clips.json'];
    const raw = encryptZipAsArshbak(zipSync(entries), PASSWORD);
    expectArshbakError(
      () => decryptAndExtractArshbak(raw, PASSWORD, 1024 * 1024 * 1024),
      'MISSING_REQUIRED_ENTRY'
    );
  });

  test('malformed clip row bounds in clips.json are rejected with INVALID_HEADER', () => {
    const entries = baseZipEntries();
    const badClip = {
      id: randomUuidV4(),
      direction: 'sent',
      audio_state: 'present',
      file_size_bytes: 100,
      duration_ms: 99_999, // exceeds 8,500 ms CHECK bound
      checksum_sha256: 'a'.repeat(64),
      context_tag: 'Morning',
      memory_note: null,
      created_at: 1_700_000_000_000,
      delivered_at: null,
      received_at: null,
      is_favorite: 0,
      played_count: 0,
      last_played_at: null,
    };
    entries['clips.json'] = new TextEncoder().encode(JSON.stringify([badClip]));
    const raw = encryptZipAsArshbak(zipSync(entries), PASSWORD);
    expectArshbakError(
      () => decryptAndExtractArshbak(raw, PASSWORD, 1024 * 1024 * 1024),
      'INVALID_HEADER'
    );
  });
});

describe('PBKDF2 benchmark helper', () => {
  test('benchmarkPbkdf2 runs at the configured iteration count', () => {
    const result = benchmarkPbkdf2(310_000);
    expect(result.iterations).toBe(310_000);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  test('default policy constant is 600,000 iterations', () => {
    expect(DEFAULT_PBKDF2_ITERATIONS).toBe(600_000);
  });
});
