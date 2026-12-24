// Phase 1 SQLite schema audit: verifies the converged schema, constraints,
// pragma state and forward-only migration guard against the real node:sqlite.
import { openDatabaseAsync } from '../__mocks__/expo-sqlite';
import {
  createArshDbApi,
  getSchemaVersion,
  initSchema,
  SCHEMA_SQL_V1,
  SCHEMA_VERSION,
} from '../src/storage/db';
import { randomUuidV4 } from '../src/utils/crypto';

const EXPECTED_SCHEMA: Record<string, string[]> = {
  couple_profile: [
    'id',
    'my_name',
    'partner_name',
    'partner_device_id',
    'my_push_token',
    'partner_push_token',
    'is_demo_mode',
    'storage_warn_bytes',
    'pairing_version',
    'pairing_verification_state',
    'partner_safety_confirmed',
    'manifest_gen',
    'tombstone_gen',
    'paired_at',
  ],
  clips: [
    'id',
    'direction',
    'audio_state',
    'local_uri',
    'file_size_bytes',
    'duration_ms',
    'checksum_sha256',
    'context_tag',
    'memory_note',
    'transfer_state',
    'attempt_count',
    'next_retry_at',
    'last_error',
    'created_at',
    'delivered_at',
    'received_at',
    'is_favorite',
    'played_count',
    'last_played_at',
  ],
  deleted_clip_ids: ['id', 'deleted_at'],
  seen_nonces: ['nonce', 'seen_at'],
};

async function tableNames(raw: Awaited<ReturnType<typeof openDatabaseAsync>>): Promise<string[]> {
  const rows = await raw.getAllAsync<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
  );
  return rows.map((r) => r.name);
}

async function columnNames(
  raw: Awaited<ReturnType<typeof openDatabaseAsync>>,
  table: string
): Promise<string[]> {
  const rows = await raw.getAllAsync<{ name: string }>(`PRAGMA table_info(${table})`);
  return rows.map((r) => r.name);
}

function validClip(id = randomUuidV4(), overrides: Record<string, unknown> = {}) {
  return {
    id,
    direction: 'sent',
    audio_state: 'present',
    local_uri: `arsh/vault/${id}.m4a`,
    file_size_bytes: 1024,
    duration_ms: 3000,
    checksum_sha256: 'a'.repeat(64),
    context_tag: 'Morning',
    memory_note: null,
    transfer_state: 'queued',
    attempt_count: 0,
    next_retry_at: null,
    last_error: null,
    created_at: 1_700_000_000_000,
    delivered_at: null,
    received_at: null,
    is_favorite: 0,
    played_count: 0,
    last_played_at: null,
    ...overrides,
  };
}

describe('SQLite schema audit (v1)', () => {
  test('fresh database converges to the audited schema and pragma state', async () => {
    const raw = await openDatabaseAsync(':memory:');
    await initSchema(raw as never);

    expect(await getSchemaVersion(raw as never)).toBe(SCHEMA_VERSION);
    expect(await tableNames(raw)).toEqual(Object.keys(EXPECTED_SCHEMA).sort());
    for (const [table, columns] of Object.entries(EXPECTED_SCHEMA)) {
      expect(await columnNames(raw, table)).toEqual(columns);
    }

    const fk = await raw.getFirstAsync<{ foreign_keys: number }>('PRAGMA foreign_keys');
    expect(fk?.foreign_keys).toBe(1);
  });

  test('initSchema is idempotent and preserves existing rows', async () => {
    const raw = await openDatabaseAsync(':memory:');
    const api = await createArshDbApi(raw as never);
    await api.upsertCoupleProfile({
      myName: 'A',
      partnerName: 'B',
      partnerDeviceId: randomUuidV4(),
      verificationState: 'verified',
      pairedAt: 123,
    });
    const clipId = randomUuidV4();
    await api.insertRecordedClip({
      id: clipId,
      fileSizeBytes: 1000,
      durationMs: 2000,
      checksumSha256: 'b'.repeat(64),
      contextTag: 'Evening',
      memoryNote: 'hello',
      createdAt: 456,
    });

    await initSchema(raw as never);
    await initSchema(raw as never);

    expect(await getSchemaVersion(raw as never)).toBe(SCHEMA_VERSION);
    expect((await api.getCoupleProfile())?.my_name).toBe('A');
    expect((await api.getClipById(clipId))?.memory_note).toBe('hello');
  });

  test('adopts a legacy user_version=0 database that already has v1 tables', async () => {
    const raw = await openDatabaseAsync(':memory:');
    await raw.execAsync(SCHEMA_SQL_V1);
    await raw.runAsync(
      `INSERT INTO seen_nonces (nonce, seen_at) VALUES ('legacy-nonce', 9)`
    );
    expect(await getSchemaVersion(raw as never)).toBe(0);

    await initSchema(raw as never);
    expect(await getSchemaVersion(raw as never)).toBe(SCHEMA_VERSION);
    expect(await raw.getFirstAsync('SELECT nonce FROM seen_nonces')).toEqual({
      nonce: 'legacy-nonce',
    });
  });

  test('refuses to open a database written by a newer app version', async () => {
    const raw = await openDatabaseAsync(':memory:');
    await raw.execAsync('PRAGMA user_version = 99');
    await expect(initSchema(raw as never)).rejects.toThrow('DB_SCHEMA_TOO_NEW:99');
  });

  test('CHECK constraints reject out-of-spec rows', async () => {
    const raw = await openDatabaseAsync(':memory:');
    await initSchema(raw as never);

    const reject = async (overrides: Record<string, unknown>) => {
      const clip = validClip(randomUuidV4(), overrides);
      const keys = Object.keys(clip);
      await expect(
        raw.runAsync(
          `INSERT INTO clips (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
          ...keys.map((k) => clip[k as keyof typeof clip])
        )
      ).rejects.toThrow();
    };

    await reject({ direction: 'sideways' });
    await reject({ audio_state: 'lost' });
    await reject({ file_size_bytes: 0 });
    await reject({ file_size_bytes: 262_145 });
    await reject({ duration_ms: 499 });
    await reject({ duration_ms: 8_501 });
    await reject({ checksum_sha256: 'short' });
    await reject({ context_tag: 'x'.repeat(65) });
    await reject({ memory_note: 'x'.repeat(121) });
    await reject({ transfer_state: 'unknown' });
    await reject({ attempt_count: -1 });
    await reject({ is_favorite: 2 });
    await reject({ played_count: -1 });

    // Valid boundary rows are accepted.
    const clip = validClip(randomUuidV4(), {
      file_size_bytes: 262_144,
      duration_ms: 8_500,
      is_favorite: 1,
      played_count: 3,
      last_played_at: 1_700_000_000_001,
    });
    const keys = Object.keys(clip);
    await raw.runAsync(
      `INSERT INTO couple_profile (id, my_name, partner_name, paired_at)
       VALUES (1, 'A', 'B', 1)`
    );
    await raw.runAsync(
      `INSERT INTO clips (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
      ...keys.map((k) => clip[k as keyof typeof clip])
    );
    await expect(
      raw.runAsync(
        `INSERT INTO couple_profile (id, my_name, partner_name, paired_at)
         VALUES (2, 'A', 'B', 1)`
      )
    ).rejects.toThrow();
  });
});
