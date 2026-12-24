// Phase 1 SQLite schema audit: verifies the converged schema, constraints,
// pragma state and forward-only migration guard against the real node:sqlite.
import { openDatabaseAsync } from '../__mocks__/expo-sqlite';
import {
  createArshDbApi,
  getSchemaVersion,
  initSchema,
  MIGRATIONS,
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
    'mood_tag',
    'time_of_day_tag',
    'is_clip_locked',
  ],
  deleted_clip_ids: ['id', 'deleted_at'],
  deleted_media_ids: ['id', 'deleted_at'],
  media_items: [
    'id',
    'media_type',
    'direction',
    'file_name',
    'file_size_bytes',
    'checksum_sha256',
    'duration_ms',
    'note',
    'mood_tag',
    'time_of_day_tag',
    'is_favorite',
    'is_clip_locked',
    'created_at_ms',
    'imported_at_ms',
    'sync_state',
    'sent_at',
    'received_at',
    'attempt_count',
    'next_retry_at',
    'last_error',
    'is_muted',
  ],
  mix_presets: [
    'id',
    'title',
    'include_voice',
    'include_video',
    'include_photo',
    'favorites_only',
    'partner_only',
    'mood_filter_csv',
    'shuffle',
    'photo_duration_sec',
    'audio_pause_sec',
    'created_at_ms',
  ],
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

describe('SQLite schema audit (v3)', () => {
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

describe('Phase 2 schema v1 -> v2 migration + keepsake metadata', () => {
  test('upgrades a populated v1 database in place with safe defaults', async () => {
    const raw = await openDatabaseAsync(':memory:');
    await raw.execAsync(SCHEMA_SQL_V1);
    await raw.execAsync('PRAGMA user_version = 1');
    await raw.runAsync(
      `INSERT INTO couple_profile (id, my_name, partner_name, paired_at)
       VALUES (1, 'A', 'B', 1)`
    );
    const id = randomUuidV4();
    await raw.runAsync(
      `INSERT INTO clips (
         id, direction, audio_state, local_uri, file_size_bytes, duration_ms,
         checksum_sha256, context_tag, memory_note, transfer_state,
         attempt_count, next_retry_at, last_error, created_at,
         delivered_at, received_at, is_favorite, played_count, last_played_at
       ) VALUES (?, 'sent', 'present', ?, 1024, 3000, ?, 'Evening', 'legacy', 'delivered',
         0, NULL, NULL, 1700000000000, NULL, NULL, 1, 2, 1700000000001)`,
      id,
      `arsh/vault/${id}.m4a`,
      'c'.repeat(64)
    );
    expect(await getSchemaVersion(raw as never)).toBe(1);

    await initSchema(raw as never);
    expect(await getSchemaVersion(raw as never)).toBe(SCHEMA_VERSION);
    expect(await columnNames(raw, 'clips')).toEqual(EXPECTED_SCHEMA.clips);
    expect(await columnNames(raw, 'mix_presets')).toEqual(EXPECTED_SCHEMA.mix_presets);

    const row = await raw.getFirstAsync<Record<string, unknown>>(
      'SELECT * FROM clips WHERE id = ?',
      id
    );
    expect(row?.memory_note).toBe('legacy');
    expect(row?.mood_tag).toBe('BIG_KISS');
    expect(row?.time_of_day_tag).toBe('Morning');
    expect(row?.is_clip_locked).toBe(0);
    expect(row?.is_favorite).toBe(1);
    expect(row?.played_count).toBe(2);
  });

  test('adds Phase 2 columns when adopting legacy user_version=0 v1 tables', async () => {
    const raw = await openDatabaseAsync(':memory:');
    await raw.execAsync(SCHEMA_SQL_V1);
    expect(await getSchemaVersion(raw as never)).toBe(0);
    await initSchema(raw as never);
    expect(await getSchemaVersion(raw as never)).toBe(SCHEMA_VERSION);
    expect(await columnNames(raw, 'clips')).toEqual(EXPECTED_SCHEMA.clips);
    expect(MIGRATIONS.map((m) => m.version)).toEqual([2, 3, 4, 5, 6]);
  });

  test('migration is idempotent after re-open', async () => {
    const raw = await openDatabaseAsync(':memory:');
    await initSchema(raw as never);
    await initSchema(raw as never);
    expect(await getSchemaVersion(raw as never)).toBe(SCHEMA_VERSION);
  });

  test('mood, time-of-day and clip lock personal metadata persist and validate', async () => {
    const raw = await openDatabaseAsync(':memory:');
    const api = await createArshDbApi(raw as never);
    const id = randomUuidV4();
    await api.insertRecordedClip({
      id,
      fileSizeBytes: 1000,
      durationMs: 2000,
      checksumSha256: 'd'.repeat(64),
      contextTag: 'Late Night',
      memoryNote: null,
      createdAt: 1_700_000_000_000,
      moodTag: 'GOODNIGHT',
      timeOfDayTag: 'Late Night',
    });
    let row = await api.getClipById(id);
    expect(row?.mood_tag).toBe('GOODNIGHT');
    expect(row?.time_of_day_tag).toBe('Late Night');
    expect(row?.is_clip_locked).toBe(0);

    const genBefore = await api.getManifestGen();
    await api.setMoodTag(id, 'FOREVER');
    await api.setClipLocked(id, true);
    row = await api.getClipById(id);
    expect(row?.mood_tag).toBe('FOREVER');
    expect(row?.is_clip_locked).toBe(1);
    expect(await api.getManifestGen()).toBe(genBefore);

    // Invalid persisted values are rejected by CHECK constraints.
    await expect(
      raw.runAsync("UPDATE clips SET mood_tag = 'INVALID' WHERE id = ?", id)
    ).rejects.toThrow();
    await expect(
      raw.runAsync("UPDATE clips SET time_of_day_tag = 'Night' WHERE id = ?", id)
    ).rejects.toThrow();
    await expect(
      raw.runAsync('UPDATE clips SET is_clip_locked = 2 WHERE id = ?', id)
    ).rejects.toThrow();
  });

  test('mix_presets CRUD + CHECK constraints', async () => {
    const raw = await openDatabaseAsync(':memory:');
    const api = await createArshDbApi(raw as never);
    const preset = await api.createMixPreset({
      title: '  Cozy Night  ',
      favoritesOnly: true,
      moodFilters: ['GOODNIGHT', 'BIG_KISS', 'NOT_REAL' as never],
      audioPauseSec: 4,
      createdAtMs: 123,
    });
    expect(preset.title).toBe('Cozy Night');
    expect(preset.favorites_only).toBe(1);
    expect(preset.mood_filter_csv).toBe('GOODNIGHT,BIG_KISS');
    expect(preset.include_voice).toBe(1);
    expect(preset.include_photo).toBe(0);
    expect(preset.audio_pause_sec).toBe(4);
    expect(preset.created_at_ms).toBe(123);

    expect(await api.getMixPresets()).toHaveLength(1);
    await expect(api.createMixPreset({ title: '   ' })).rejects.toThrow('INVALID_PRESET_TITLE');
    await expect(
      raw.runAsync(
        `INSERT INTO mix_presets (title, audio_pause_sec, created_at_ms) VALUES ('bad', 99, 1)`
      )
    ).rejects.toThrow();
    await api.deleteMixPreset(preset.id);
    expect(await api.getMixPresets()).toHaveLength(0);
  });
});

describe('Phase 3 schema v2 -> v3 migration + media_items constraints', () => {
  test('upgrades a populated v2 database in place and preserves clips/presets', async () => {
    const raw = await openDatabaseAsync(':memory:');
    await raw.execAsync(SCHEMA_SQL_V1);
    await raw.execAsync('PRAGMA user_version = 1');
    await raw.execAsync(MIGRATIONS.find((m) => m.version === 2)!.sql);
    await raw.execAsync('PRAGMA user_version = 2');
    await raw.runAsync(
      `INSERT INTO couple_profile (id, my_name, partner_name, paired_at) VALUES (1, 'A', 'B', 1)`
    );
    await raw.runAsync(
      `INSERT INTO mix_presets (title, mood_filter_csv, created_at_ms) VALUES ('Night', 'GOODNIGHT', 7)`
    );
    expect(await getSchemaVersion(raw as never)).toBe(2);

    await initSchema(raw as never);
    expect(await getSchemaVersion(raw as never)).toBe(SCHEMA_VERSION);
    expect(await columnNames(raw, 'media_items')).toEqual(EXPECTED_SCHEMA.media_items);
    const preset = await raw.getFirstAsync<{ title: string; mood_filter_csv: string }>(
      'SELECT title, mood_filter_csv FROM mix_presets'
    );
    expect(preset).toEqual({ title: 'Night', mood_filter_csv: 'GOODNIGHT' });
    expect(await raw.getFirstAsync<{ my_name: string }>('SELECT my_name FROM couple_profile')).toEqual({
      my_name: 'A',
    });
  });

  test('media_items CHECK constraints reject invalid rows and accept bounds', async () => {
    const raw = await openDatabaseAsync(':memory:');
    await initSchema(raw as never);
    const row = (id: string) => ({
      id,
      media_type: 'photo',
      direction: 'sent',
      file_name: `kiss_${id}.jpg`,
      file_size_bytes: 1024,
      checksum_sha256: 'e'.repeat(64),
      duration_ms: 0,
      note: '',
      mood_tag: 'BIG_KISS',
      time_of_day_tag: 'Morning',
      is_favorite: 0,
      is_clip_locked: 0,
      created_at_ms: 1_700_000_000_000,
      imported_at_ms: 1_700_000_000_000,
    });
    const insert = async (r: Record<string, unknown>) => {
      const keys = Object.keys(r);
      await raw.runAsync(
        `INSERT INTO media_items (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`,
        ...keys.map((k) => r[k])
      );
    };
    const reject = async (overrides: Record<string, unknown>) => {
      const id = randomUuidV4();
      const r = row(id);
      for (const [k, v] of Object.entries(overrides)) {
        (r as Record<string, unknown>)[k] =
          k === 'file_name' && typeof v === 'string' && v.includes('{id}')
            ? v.replace('{id}', id)
            : v;
      }
      await expect(insert(r)).rejects.toThrow();
    };

    await reject({ media_type: 'audio' });
    await reject({ direction: 'sideways' });
    await reject({ file_name: 'x' });
    await reject({ file_size_bytes: 0 });
    await reject({ file_size_bytes: 52_428_801 });
    await reject({ checksum_sha256: 'short' });
    await reject({ duration_ms: -1 });
    await reject({ duration_ms: 3_600_001 });
    await reject({ note: 'x'.repeat(121) });
    await reject({ mood_tag: 'INVALID' });
    await reject({ time_of_day_tag: 'Night' });
    await reject({ is_favorite: 2 });
    await reject({ is_clip_locked: 2 });

    const id = randomUuidV4();
    await insert({
      ...row(id),
      file_size_bytes: 52_428_800,
      duration_ms: 3_600_000,
      note: 'n'.repeat(120),
      mood_tag: 'FOREVER',
      time_of_day_tag: 'Late Night',
      is_favorite: 1,
      is_clip_locked: 1,
    });
    const stored = await raw.getFirstAsync<Record<string, unknown>>(
      'SELECT * FROM media_items WHERE id = ?',
      id
    );
    expect(stored).toMatchObject({
      file_size_bytes: 52_428_800,
      duration_ms: 3_600_000,
      mood_tag: 'FOREVER',
      is_favorite: 1,
      is_clip_locked: 1,
    });
    // UNIQUE file_name constraint.
    const id2 = randomUuidV4();
    await expect(insert({ ...row(id2), file_name: `kiss_${id}.jpg` })).rejects.toThrow();
  });
});
