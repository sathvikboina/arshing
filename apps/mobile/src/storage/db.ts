// Local SQLite schema (spec §3.2) — WAL, foreign_keys ON, user_version = 1,
// 4 tables. couple_profile + clips prefix are verbatim from the spec; the
// clips tail and tables 3–4 are reconstructed from §7–§9 & §17.1 (the PDF
// truncates table 2) and marked RECONSTRUCTED below.
import * as SQLite from 'expo-sqlite';
import { Paths } from 'expo-file-system';
import type { PairingVerificationState } from '../types/models';
import { ensureDir, DIR_NAMES } from './fs';

export const SCHEMA_VERSION = 1;

let _db: SQLite.SQLiteDatabase | null = null;

export interface CoupleProfileRow {
  id: number;
  my_name: string;
  partner_name: string;
  partner_device_id: string | null;
  my_push_token: string | null;
  partner_push_token: string | null;
  is_demo_mode: number;
  storage_warn_bytes: number;
  pairing_version: number;
  pairing_verification_state: PairingVerificationState;
  partner_safety_confirmed: number;
  manifest_gen: number;
  tombstone_gen: number;
  paired_at: number;
}

export async function getDb(): Promise<SQLite.SQLiteDatabase> {
  if (_db) return _db;
  const dbDir = ensureDir(DIR_NAMES.db);
  // openDatabaseAsync's 3rd argument is the directory path/URI holding the db file.
  _db = await SQLite.openDatabaseAsync('arsh.db', {}, dbDir.uri);
  await _db.execAsync(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA user_version = 1;

    CREATE TABLE IF NOT EXISTS couple_profile (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      my_name TEXT NOT NULL,
      partner_name TEXT NOT NULL,
      partner_device_id TEXT,
      my_push_token TEXT,
      partner_push_token TEXT,
      is_demo_mode INTEGER NOT NULL DEFAULT 0 CHECK (is_demo_mode IN (0, 1)),
      storage_warn_bytes INTEGER NOT NULL DEFAULT 262144000,
      pairing_version INTEGER NOT NULL DEFAULT 1,
      pairing_verification_state TEXT NOT NULL DEFAULT 'unverified'
        CHECK (pairing_verification_state IN ('unverified', 'local_confirmed', 'verified', 'mismatch')),
      partner_safety_confirmed INTEGER NOT NULL DEFAULT 0 CHECK (partner_safety_confirmed IN (0, 1)),
      manifest_gen INTEGER NOT NULL DEFAULT 1,
      tombstone_gen INTEGER NOT NULL DEFAULT 0,
      paired_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS clips (
      id TEXT PRIMARY KEY,
      direction TEXT NOT NULL CHECK (direction IN ('sent', 'received')),
      audio_state TEXT NOT NULL CHECK (audio_state IN ('present', 'reclaimed', 'missing')),
      local_uri TEXT,
      file_size_bytes INTEGER NOT NULL CHECK (file_size_bytes BETWEEN 1 AND 262144),
      duration_ms INTEGER NOT NULL CHECK (duration_ms BETWEEN 500 AND 8500),
      checksum_sha256 TEXT NOT NULL CHECK (length(checksum_sha256) = 64),
      context_tag TEXT NOT NULL CHECK (length(context_tag) <= 64),
      memory_note TEXT CHECK (memory_note IS NULL OR length(memory_note) <= 120),
      transfer_state TEXT NOT NULL
        CHECK (transfer_state IN ('queued', 'sending', 'delivered', 'failed', 'received')),
      attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
      next_retry_at INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      -- RECONSTRUCTED tail columns referenced in §7 & §8:
      delivered_at INTEGER,
      received_at INTEGER,
      is_favorite INTEGER NOT NULL DEFAULT 0 CHECK (is_favorite IN (0, 1)),
      played_count INTEGER NOT NULL DEFAULT 0 CHECK (played_count >= 0),
      last_played_at INTEGER
    );

    -- RECONSTRUCTED Table 3 (referenced in §7.4, §8.3, §8.4, §17.1):
    CREATE TABLE IF NOT EXISTS deleted_clip_ids (
      id TEXT PRIMARY KEY,
      deleted_at INTEGER NOT NULL
    );

    -- RECONSTRUCTED Table 4 (signaling replay protection; §9.2, §17.1):
    CREATE TABLE IF NOT EXISTS seen_nonces (
      nonce TEXT PRIMARY KEY,
      seen_at INTEGER NOT NULL
    );
  `);
  return _db;
}

/** Test-only hook to drop the cached handle. */
export function resetDbHandleForTests(): void {
  _db = null;
}

/** Cold-start step 4 & 5: prune stale signaling nonces and reset stuck 'sending' rows. */
export async function runDbColdStartCleanup(now = Date.now()): Promise<void> {
  const db = await getDb();
  const nonceCutoff = now - 10 * 60_000;
  await db.withTransactionAsync(async () => {
    await db.runAsync('DELETE FROM seen_nonces WHERE seen_at < ?', nonceCutoff);
    await db.runAsync("UPDATE clips SET transfer_state = 'queued' WHERE transfer_state = 'sending'");
  });
}

export async function getAudioStorageBytes(): Promise<number> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ total: number }>(
    "SELECT COALESCE(SUM(CASE WHEN audio_state = 'present' THEN file_size_bytes ELSE 0 END), 0) AS total FROM clips"
  );
  return row?.total ?? 0;
}

// ---------- seen_nonces (signaling replay guard) ----------

export async function isNonceSeen(nonce: string): Promise<boolean> {
  const db = await getDb();
  const row = await db.getFirstAsync<{ nonce: string }>(
    'SELECT nonce FROM seen_nonces WHERE nonce = ?',
    nonce
  );
  return row !== null;
}

export async function rememberNonce(nonce: string, now = Date.now()): Promise<void> {
  const db = await getDb();
  await db.runAsync('INSERT OR IGNORE INTO seen_nonces (nonce, seen_at) VALUES (?, ?)', nonce, now);
}

// ---------- couple_profile ----------

export async function getCoupleProfile(): Promise<CoupleProfileRow | null> {
  const db = await getDb();
  return db.getFirstAsync<CoupleProfileRow>('SELECT * FROM couple_profile WHERE id = 1');
}

export async function upsertCoupleProfile(p: {
  myName: string;
  partnerName: string;
  partnerDeviceId: string | null;
  isDemoMode?: boolean;
  pairingVersion?: number;
  verificationState?: PairingVerificationState;
  pairedAt?: number;
}): Promise<void> {
  const db = await getDb();
  await db.runAsync(
    `INSERT INTO couple_profile
       (id, my_name, partner_name, partner_device_id, is_demo_mode, pairing_version,
        pairing_verification_state, partner_safety_confirmed, manifest_gen, tombstone_gen, paired_at)
     VALUES (1, ?, ?, ?, ?, ?, ?, 0, 1, 0, ?)
     ON CONFLICT(id) DO UPDATE SET
       my_name = excluded.my_name,
       partner_name = excluded.partner_name,
       partner_device_id = excluded.partner_device_id,
       is_demo_mode = excluded.is_demo_mode,
       pairing_version = excluded.pairing_version,
       pairing_verification_state = excluded.pairing_verification_state`,
    p.myName,
    p.partnerName,
    p.partnerDeviceId,
    p.isDemoMode ? 1 : 0,
    p.pairingVersion ?? 1,
    p.verificationState ?? 'unverified',
    p.pairedAt ?? Date.now()
  );
}

export async function setPartnerDeviceId(partnerDeviceId: string): Promise<void> {
  const db = await getDb();
  await db.runAsync('UPDATE couple_profile SET partner_device_id = ? WHERE id = 1', partnerDeviceId);
}

/**
 * User tapped "Codes Match": unverified -> local_confirmed, or verified when
 * partner_safety_confirmed = 1. Idempotent if already local_confirmed/verified.
 */
export async function markLocalCodesConfirmed(): Promise<PairingVerificationState> {
  const db = await getDb();
  const row = await getCoupleProfile();
  if (!row) throw new Error('NO_COUPLE_PROFILE');
  if (row.pairing_verification_state === 'verified') return 'verified';
  if (row.pairing_verification_state === 'mismatch') return 'mismatch';
  const next: PairingVerificationState = row.partner_safety_confirmed === 1 ? 'verified' : 'local_confirmed';
  await db.runAsync(
    "UPDATE couple_profile SET pairing_verification_state = ? WHERE id = 1",
    next
  );
  return next;
}

/**
 * Valid partner SAFETY_CONFIRM(confirmed): partner_safety_confirmed = 1, promote
 * to verified when locally confirmed. Idempotent for the same pairingVersion.
 */
export async function applyPartnerSafetyConfirm(): Promise<PairingVerificationState> {
  const db = await getDb();
  const row = await getCoupleProfile();
  if (!row) throw new Error('NO_COUPLE_PROFILE');
  if (row.pairing_verification_state === 'mismatch') return 'mismatch';
  const next: PairingVerificationState =
    row.pairing_verification_state === 'local_confirmed' || row.pairing_verification_state === 'verified'
      ? 'verified'
      : 'unverified';
  await db.runAsync(
    'UPDATE couple_profile SET partner_safety_confirmed = 1, pairing_verification_state = ? WHERE id = 1',
    next
  );
  return next;
}

export async function markSafetyMismatch(): Promise<void> {
  const db = await getDb();
  await db.runAsync("UPDATE couple_profile SET pairing_verification_state = 'mismatch' WHERE id = 1");
}

/** Increment manifest_gen (only on shared metadata/tombstone mutations). */
export async function bumpManifestGen(): Promise<number> {
  const db = await getDb();
  await db.runAsync('UPDATE couple_profile SET manifest_gen = manifest_gen + 1 WHERE id = 1');
  const row = await db.getFirstAsync<{ manifest_gen: number }>(
    'SELECT manifest_gen FROM couple_profile WHERE id = 1'
  );
  return row?.manifest_gen ?? 1;
}
