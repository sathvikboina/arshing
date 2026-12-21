// App-private filesystem layout (spec §2, §9). All paths live under
// <documentDirectory>/arsh/. Phase 0 spike verifies expo-file-system handle
// semantics (open/writeBytes/close/atomic rename) on Android 16 hardware.
import { Directory, File, Paths } from 'expo-file-system';

export const DIR_NAMES = {
  root: 'arsh',
  db: 'arsh/db',
  vault: 'arsh/vault',
  tmpTransfers: 'arsh/tmp/transfers',
  restoreStaging: 'arsh/restore_staging',
  quarantine: 'arsh/quarantine',
} as const;

function dirOf(relative: string): Directory {
  const parts = relative.split('/');
  return new Directory(Paths.document, ...parts);
}

export function arshDir(relative: string): Directory {
  return dirOf(relative);
}

export function ensureDir(relative: string): Directory {
  const dir = dirOf(relative);
  if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
  return dir;
}

/** Creates every app-private directory on cold start. Idempotent. */
export function ensureAppDirectories(): void {
  ensureDir(DIR_NAMES.db);
  ensureDir(DIR_NAMES.vault);
  ensureDir(DIR_NAMES.tmpTransfers);
  ensureDir(DIR_NAMES.restoreStaging);
  ensureDir(DIR_NAMES.quarantine);
}

export function vaultFile(clipId: string): File {
  return new File(dirOf(DIR_NAMES.vault), `${clipId}.m4a`);
}

export function tempTransferFile(clipId: string, transferNonce: string): File {
  return new File(dirOf(DIR_NAMES.tmpTransfers), `${clipId}-${transferNonce}.part`);
}

/** Deletes every *.part file in arsh/tmp/transfers/ (cold-start unconditional wipe, spec §9.2). */
export function wipeTempTransfers(): void {
  const dir = dirOf(DIR_NAMES.tmpTransfers);
  if (!dir.exists) return;
  for (const entry of dir.list()) {
    if (entry instanceof File) {
      try {
        entry.delete();
      } catch {
        // A handle may still be settling after a >1.5s native write; the
        // unique <id>-<nonce>.part name prevents any collision.
      }
    }
  }
}

export async function sha256FileHex(file: File): Promise<string> {
  return (await file.digest('SHA-256')).toLowerCase();
}

export function fileSizeOrNull(file: File): number | null {
  try {
    return file.exists ? file.size : null;
  } catch {
    return null;
  }
}

export function availableDiskBytes(): number {
  try {
    return Paths.availableDiskSpace;
  } catch {
    return 0;
  }
}
