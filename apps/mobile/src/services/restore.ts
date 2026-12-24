// Phase 3 §10.2: journal-first restore with deterministic cold-start recovery.
// A restore is never allowed to clobber pre-existing Vault recordings: the
// journal records preExistingVaultIds before any decryption/extraction begins,
// and every recovery path only touches files this restore created.
import {
  ArshbakError,
  FREE_DISK_RESERVE_BYTES,
  decryptAndExtractArshbak,
  parseArshbakHeader,
  type BackupPayload,
} from '../backup/arshbak';
import type { ArshDbApi } from '../storage/db';
import type { FileStore } from '../storage/fs';
import { isSafeUuidV4 } from '../utils/protocol';

export type RestoreStage =
  | 'preparing'
  | 'extracting'
  | 'prepared'
  | 'copying_files'
  | 'files_copied'
  | 'db_committed';

export interface RestoreJournal {
  version: 1;
  stage: RestoreStage;
  createdAt: number;
  preExistingVaultIds: string[];
  extractedIds: string[];
  copiedUncommittedIds: string[];
  clips?: BackupPayload['clips'];
  tombstones?: BackupPayload['tombstones'];
}

export interface RestoreOutcome {
  stage: RestoreStage;
  payload?: BackupPayload;
  recovered: boolean;
}

const JOURNAL_NAME = 'journal.json';
const JOURNAL_TMP = 'journal.json.tmp';
const CLIPS_STAGING_NAME = 'clips.json';
const CLIPS_STAGING_TMP = 'clips.json.tmp';
const TOMBSTONES_STAGING_NAME = 'tombstones.json';
const TOMBSTONES_STAGING_TMP = 'tombstones.json.tmp';
const RESTORE_TMP_SUFFIX = '.restore.tmp';

function vaultTmpName(id: string): string {
  return `${id}${RESTORE_TMP_SUFFIX}`;
}

async function writeJournal(fs: FileStore, journal: RestoreJournal): Promise<void> {
  const bytes = new TextEncoder().encode(JSON.stringify(journal));
  // Atomic replace: write .tmp then same-mount rename over journal.json.
  await fs.writeBytes('restore_staging', JOURNAL_TMP, bytes);
  await fs.move('restore_staging', JOURNAL_TMP, 'restore_staging', JOURNAL_NAME);
}

async function readJournal(fs: FileStore): Promise<RestoreJournal | null> {
  try {
    if (!(await fs.exists('restore_staging', JOURNAL_NAME))) return null;
    const raw = await fs.readBytes('restore_staging', JOURNAL_NAME);
    const parsed = JSON.parse(new TextDecoder().decode(raw)) as RestoreJournal;
    if (!isValidJournal(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isValidJournal(j: unknown): j is RestoreJournal {
  if (!j || typeof j !== 'object' || Array.isArray(j)) return false;
  const o = j as Record<string, unknown>;
  const stages: RestoreStage[] = [
    'preparing',
    'extracting',
    'prepared',
    'copying_files',
    'files_copied',
    'db_committed',
  ];
  if (o.version !== 1) return false;
  if (typeof o.stage !== 'string' || !stages.includes(o.stage as RestoreStage)) return false;
  if (typeof o.createdAt !== 'number' || !Number.isFinite(o.createdAt)) return false;
  if (!Array.isArray(o.preExistingVaultIds)) return false;
  if (!o.preExistingVaultIds.every((x) => typeof x === 'string')) return false;
  if (!Array.isArray(o.extractedIds)) return false;
  if (!o.extractedIds.every((x) => typeof x === 'string' && isSafeUuidV4(x))) return false;
  if (!Array.isArray(o.copiedUncommittedIds)) return false;
  if (!o.copiedUncommittedIds.every((x) => typeof x === 'string' && isSafeUuidV4(x))) return false;
  if (o.clips !== undefined && !Array.isArray(o.clips)) return false;
  if (o.tombstones !== undefined && !Array.isArray(o.tombstones)) return false;
  return true;
}

async function deleteVaultRestoreTmp(fs: FileStore): Promise<void> {
  const files = await fs.list('vault');
  for (const f of files) {
    if (f.name.endsWith(RESTORE_TMP_SUFFIX)) {
      await fs.deleteIfExists('vault', f.name);
    }
  }
}

async function cleanupAll(fs: FileStore): Promise<void> {
  await deleteVaultRestoreTmp(fs);
  await fs.clearDir('restore_staging');
}

async function collectPreExistingVaultIds(fs: FileStore, db: ArshDbApi): Promise<string[]> {
  const set = new Set<string>();
  try {
    for (const id of await db.getExistingVaultClipIds()) {
      if (isSafeUuidV4(id)) set.add(id.toLowerCase());
    }
  } catch {
    // DB may be unavailable in isolated recovery tests; vault listing still protects files.
  }
  for (const f of await fs.list('vault')) {
    const m = /^([0-9a-f-]{36})\.m4a$/i.exec(f.name);
    if (m && isSafeUuidV4(m[1])) set.add(m[1].toLowerCase());
  }
  return [...set].sort();
}

function expectedChecksums(clips: BackupPayload['clips'] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const c of clips ?? []) {
    if (typeof c.id === 'string' && typeof c.checksum_sha256 === 'string') {
      map.set(c.id.toLowerCase(), c.checksum_sha256.toLowerCase());
    }
  }
  return map;
}

async function writeStagingJson(
  fs: FileStore,
  tmpName: string,
  targetName: string,
  data: unknown
): Promise<void> {
  const bytes = new TextEncoder().encode(JSON.stringify(data));
  await fs.writeBytes('restore_staging', tmpName, bytes);
  await fs.move('restore_staging', tmpName, 'restore_staging', targetName);
}

async function readStagingJson<T>(fs: FileStore, name: string): Promise<T | null> {
  try {
    if (!(await fs.exists('restore_staging', name))) return null;
    const raw = await fs.readBytes('restore_staging', name);
    return JSON.parse(new TextDecoder().decode(raw)) as T;
  } catch {
    return null;
  }
}

async function loadJournalMetadata(
  fs: FileStore,
  journal: RestoreJournal
): Promise<{ clips: BackupPayload['clips'] | null; tombstones: BackupPayload['tombstones'] }> {
  // Prefer sidecar staging files (keeps journal.json tiny across per-file writes),
  // falling back to inline journal fields for backwards compatibility.
  const clips =
    journal.clips ?? (await readStagingJson<BackupPayload['clips']>(fs, CLIPS_STAGING_NAME));
  const tombstones =
    journal.tombstones ??
    (await readStagingJson<BackupPayload['tombstones']>(fs, TOMBSTONES_STAGING_NAME)) ??
    [];
  return { clips: Array.isArray(clips) ? clips : null, tombstones: Array.isArray(tombstones) ? tombstones : [] };
}

/** Verifies every extracted staging file still matches the journal metadata. */
async function stagingIntact(
  fs: FileStore,
  journal: RestoreJournal,
  clips: BackupPayload['clips'] | null
): Promise<boolean> {
  if (!clips) return false;
  const sums = expectedChecksums(clips);
  for (const id of journal.extractedIds) {
    if (!(await fs.exists('restore_staging', `${id}.m4a`))) return false;
    const expected = sums.get(id.toLowerCase());
    if (!expected) return false;
    try {
      const actual = await fs.sha256Hex('restore_staging', `${id}.m4a`);
      if (actual.toLowerCase() !== expected) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Copies verified extracted staging files into Vault via *.restore.tmp and
 * never overwrites any pre-existing Vault recording.
 */
async function copyExtractedToVault(
  fs: FileStore,
  journal: RestoreJournal,
  clips: BackupPayload['clips']
): Promise<void> {
  const preExisting = new Set(journal.preExistingVaultIds.map((x) => x.toLowerCase()));
  const sums = expectedChecksums(clips);
  for (const id of journal.extractedIds) {
    const lower = id.toLowerCase();
    if (preExisting.has(lower)) continue;
    const expected = sums.get(lower);
    const actual = await fs.sha256Hex('restore_staging', `${id}.m4a`);
    if (!expected || actual.toLowerCase() !== expected) {
      throw new ArshbakError('INVALID_HEADER', `EXTRACTED_CHECKSUM_MISMATCH:${id}`);
    }
    if (!journal.copiedUncommittedIds.includes(id)) {
      journal.copiedUncommittedIds.push(id);
      // Persist intent before touching Vault so rollback knows the exact new file.
      await writeJournal(fs, journal);
    }
    const bytes = await fs.readBytes('restore_staging', `${id}.m4a`);
    // Stage copy under a tmp name then atomically rename into vault.
    await fs.writeBytes('vault', vaultTmpName(id), bytes);
    await fs.move('vault', vaultTmpName(id), 'vault', `${id}.m4a`);
  }
}

async function verifyCopiedFiles(
  fs: FileStore,
  journal: RestoreJournal,
  clips: BackupPayload['clips']
): Promise<void> {
  const preExisting = new Set(journal.preExistingVaultIds.map((x) => x.toLowerCase()));
  const sums = expectedChecksums(clips);
  for (const id of journal.extractedIds) {
    const lower = id.toLowerCase();
    if (preExisting.has(lower)) continue;
    if (!(await fs.exists('vault', `${id}.m4a`))) {
      throw new ArshbakError('INVALID_HEADER', `MISSING_COPIED_FILE:${id}`);
    }
    const actual = await fs.sha256Hex('vault', `${id}.m4a`);
    const expected = sums.get(lower);
    if (!expected || actual.toLowerCase() !== expected) {
      throw new ArshbakError('INVALID_HEADER', `COPIED_CHECKSUM_MISMATCH:${id}`);
    }
  }
}

async function commitMetadata(
  fs: FileStore,
  db: ArshDbApi,
  clips: BackupPayload['clips'] | null,
  tombstones: BackupPayload['tombstones']
): Promise<void> {
  if (!clips) throw new ArshbakError('INVALID_HEADER', 'JOURNAL_MISSING_CLIPS');
  await db.commitRestoredMetadata(clips, tombstones, fs);
}

/**
 * Runs a complete journal-first restore. On any pre-commit failure, staging and
 * *.restore.tmp are wiped while pre-existing Vault files remain untouched.
 */
export async function restoreFromArshbak(
  fs: FileStore,
  db: ArshDbApi,
  raw: Uint8Array,
  password: string,
  options: { now?: () => number } = {}
): Promise<{ header: ReturnType<typeof parseArshbakHeader>['header']; payload: BackupPayload }> {
  const now = options.now ?? (() => Date.now());

  // Header validation + disk pre-check happen BEFORE staging journal creation.
  const { header } = parseArshbakHeader(raw);
  const freeDiskBytes = await fs.getFreeDiskBytes();
  if (freeDiskBytes < FREE_DISK_RESERVE_BYTES) {
    throw new ArshbakError('ZIP_BOMB_LIMIT', 'INSUFFICIENT_FREE_DISK');
  }

  // A stale journal from an older interrupted restore must be resolved first.
  if (await fs.exists('restore_staging', JOURNAL_NAME)) {
    await recoverRestoreJournal(fs, db);
  } else {
    await fs.clearDir('restore_staging');
    await deleteVaultRestoreTmp(fs);
  }

  const preExistingVaultIds = await collectPreExistingVaultIds(fs, db);
  const journal: RestoreJournal = {
    version: 1,
    stage: 'preparing',
    createdAt: now(),
    preExistingVaultIds,
    extractedIds: [],
    copiedUncommittedIds: [],
  };
  await writeJournal(fs, journal);

  let payload: BackupPayload;
  let committed = false;
  try {
    journal.stage = 'extracting';
    await writeJournal(fs, journal);

    ({ payload } = decryptAndExtractArshbak(raw, password, freeDiskBytes));
    for (const [id, bytes] of payload.audioFiles) {
      const lower = id.toLowerCase();
      await fs.writeBytes('restore_staging', `${lower}.m4a`, bytes);
      journal.extractedIds.push(lower);
    }
    // Persist clips/tombstones once in sidecar staging files so per-file journal
    // updates stay O(1) instead of rewriting large metadata on every copied clip.
    await writeStagingJson(fs, CLIPS_STAGING_TMP, CLIPS_STAGING_NAME, payload.clips);
    await writeStagingJson(
      fs,
      TOMBSTONES_STAGING_TMP,
      TOMBSTONES_STAGING_NAME,
      payload.tombstones
    );
    journal.stage = 'prepared';
    await writeJournal(fs, journal);

    journal.stage = 'copying_files';
    await writeJournal(fs, journal);
    await copyExtractedToVault(fs, journal, payload.clips);
    await deleteVaultRestoreTmp(fs);

    journal.stage = 'files_copied';
    await writeJournal(fs, journal);
    await verifyCopiedFiles(fs, journal, payload.clips);

    await commitMetadata(fs, db, payload.clips, payload.tombstones);
    committed = true;
    journal.stage = 'db_committed';
    await writeJournal(fs, journal);
  } catch (err) {
    if (!committed) {
      // Pre-commit failure: rollback only files created by this restore.
      try {
        await deleteVaultRestoreTmp(fs);
        const preExisting = new Set(journal.preExistingVaultIds.map((x) => x.toLowerCase()));
        for (const id of journal.copiedUncommittedIds) {
          const lower = id.toLowerCase();
          if (!preExisting.has(lower)) {
            await fs.deleteIfExists('vault', `${lower}.m4a`);
          }
        }
        await fs.clearDir('restore_staging');
      } catch {
        // Best-effort rollback; cold-start recovery resolves any remainder.
      }
    }
    throw err;
  }

  // Committed: leftover cleanup failure is safe (cold-start case 7 finishes it).
  await cleanupAll(fs);
  return { header, payload };
}

/**
 * §10.2 deterministic 7-case cold-start recovery matrix. Runs before sync/Vault
 * rendering and never mutates pre-existing Vault recordings.
 */
export async function recoverRestoreJournal(
  fs: FileStore,
  db: ArshDbApi
): Promise<RestoreOutcome> {
  const stagingFiles = await fs.list('restore_staging');
  const hasJournal = stagingFiles.some((f) => f.name === JOURNAL_NAME);

  // Case 1: staging dir without journal.json -> delete staging + vault tmp, zero DB/Vault mutation.
  if (!hasJournal) {
    if (stagingFiles.length > 0) {
      await cleanupAll(fs);
      return { stage: 'preparing', recovered: true };
    }
    await deleteVaultRestoreTmp(fs);
    return { stage: 'preparing', recovered: false };
  }

  const journal = await readJournal(fs);

  // Case 2: invalid or truncated journal -> delete staging + vault tmp, safe diagnostic.
  if (!journal) {
    await cleanupAll(fs);
    return { stage: 'preparing', recovered: true };
  }

  // Cases 3 & 4: interrupted decryption (preparing) / extraction (extracting).
  if (journal.stage === 'preparing' || journal.stage === 'extracting') {
    await cleanupAll(fs);
    return { stage: journal.stage, recovered: true };
  }

  // Case 5: interrupted copy (prepared / copying_files).
  if (journal.stage === 'prepared' || journal.stage === 'copying_files') {
    await deleteVaultRestoreTmp(fs);
    const { clips, tombstones } = await loadJournalMetadata(fs, journal);
    if (clips && (await stagingIntact(fs, journal, clips))) {
      let committed = false;
      try {
        journal.stage = 'copying_files';
        await writeJournal(fs, journal);
        await copyExtractedToVault(fs, journal, clips);
        await deleteVaultRestoreTmp(fs);
        journal.stage = 'files_copied';
        await writeJournal(fs, journal);
        await verifyCopiedFiles(fs, journal, clips);
        await commitMetadata(fs, db, clips, tombstones);
        committed = true;
        journal.stage = 'db_committed';
        await writeJournal(fs, journal);
        await cleanupAll(fs);
        return { stage: 'db_committed', recovered: true };
      } catch {
        if (committed) {
          await cleanupAll(fs);
          return { stage: 'db_committed', recovered: true };
        }
        // Fall through to rollback path below.
      }
    }
    const preExisting = new Set(journal.preExistingVaultIds.map((x) => x.toLowerCase()));
    for (const id of journal.copiedUncommittedIds) {
      const lower = id.toLowerCase();
      if (!preExisting.has(lower)) {
        await fs.deleteIfExists('vault', `${lower}.m4a`);
      }
    }
    await cleanupAll(fs);
    return { stage: journal.stage, recovered: true };
  }

  // Case 6: interrupted SQLite commit (files_copied).
  if (journal.stage === 'files_copied') {
    let committed = false;
    try {
      const { clips, tombstones } = await loadJournalMetadata(fs, journal);
      if (!clips) throw new ArshbakError('INVALID_HEADER', 'JOURNAL_MISSING_CLIPS');
      await verifyCopiedFiles(fs, journal, clips);
      await commitMetadata(fs, db, clips, tombstones);
      committed = true;
      journal.stage = 'db_committed';
      await writeJournal(fs, journal);
    } catch {
      if (!committed) {
        // Verification/commit failed: unlink only new copied files, leave DB untouched.
        const preExisting = new Set(journal.preExistingVaultIds.map((x) => x.toLowerCase()));
        for (const id of journal.copiedUncommittedIds) {
          const lower = id.toLowerCase();
          if (!preExisting.has(lower)) {
            await fs.deleteIfExists('vault', `${lower}.m4a`);
          }
        }
        await cleanupAll(fs);
        return { stage: 'files_copied', recovered: true };
      }
    }
    await cleanupAll(fs);
    return { stage: 'db_committed', recovered: true };
  }

  // Case 7: completed DB commit, leftover files (db_committed).
  await cleanupAll(fs);
  return { stage: 'db_committed', recovered: true };
}
