// App-private filesystem layout (spec §2, §9). All paths live under
// <documentDirectory>/arsh/. `FileStore` is the single validated adapter for
// every file operation so tests can swap in an in-memory implementation and
// production never hand-builds a path string.
import { Directory, File, Paths } from 'expo-file-system';

export const DIR_NAMES = {
  root: 'arsh',
  db: 'arsh/db',
  vault: 'arsh/vault',
  /** Phase 3 local photo/video vault ("kisses/" confinement prefix). */
  kisses: 'arsh/kisses',
  tmpTransfers: 'arsh/tmp/transfers',
  restoreStaging: 'arsh/restore_staging',
  quarantine: 'arsh/quarantine',
} as const;

// ---------- low-level helpers (kept for storage/db.ts) ----------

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
  ensureDir(DIR_NAMES.kisses);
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

/** Deletes every file in arsh/tmp/transfers/ (cold-start unconditional wipe, spec §9.2). */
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

// ---------- FileStore adapter (spec §7, §9) ----------

export type ArshDirName = 'vault' | 'kisses' | 'tmp/transfers' | 'restore_staging' | 'quarantine';

export interface FileEntry {
  name: string;
  sizeBytes: number;
  mtimeMs: number;
}

export interface FileStore {
  getFreeDiskBytes(): Promise<number>;
  exists(dir: ArshDirName, name: string): Promise<boolean>;
  stat(dir: ArshDirName, name: string): Promise<FileEntry | null>;
  list(dir: ArshDirName): Promise<FileEntry[]>;
  readBytes(dir: ArshDirName, name: string): Promise<Uint8Array>;
  /** Single-write helper (RAM-buffered 256 KB max clip). */
  writeBytes(dir: ArshDirName, name: string, data: Uint8Array): Promise<void>;
  sha256Hex(dir: ArshDirName, name: string): Promise<string>;
  move(fromDir: ArshDirName, fromName: string, toDir: ArshDirName, toName: string): Promise<void>;
  deleteIfExists(dir: ArshDirName, name: string): Promise<void>;
  clearDir(dir: ArshDirName): Promise<void>;
}

const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;

function assertSafeName(name: string): void {
  if (!name || name === '.' || name === '..' || !SAFE_FILENAME_RE.test(name)) {
    throw new Error(`UNSAFE_FILENAME:${name}`);
  }
}

export function createExpoFileStore(): FileStore {
  const dirObj = (name: ArshDirName) => new Directory(Paths.document, 'arsh', ...name.split('/'));
  const fileObj = (dir: ArshDirName, name: string) => {
    assertSafeName(name);
    return new File(dirObj(dir), name);
  };

  return {
    async getFreeDiskBytes(): Promise<number> {
      // SDK 58: Paths.availableDiskSpace (bytes free in app-private storage).
      return Paths.availableDiskSpace ?? Number.MAX_SAFE_INTEGER;
    },

    async exists(dir, name) {
      return fileObj(dir, name).exists;
    },

    async stat(dir, name) {
      const f = fileObj(dir, name);
      if (!f.exists) return null;
      return {
        name,
        sizeBytes: f.size ?? 0,
        mtimeMs: f.modificationTime ?? Date.now(),
      };
    },

    async list(dir) {
      const d = dirObj(dir);
      if (!d.exists) return [];
      const out: FileEntry[] = [];
      for (const item of d.list()) {
        if (item instanceof File) {
          out.push({
            name: item.name,
            sizeBytes: item.size ?? 0,
            mtimeMs: item.modificationTime ?? Date.now(),
          });
        }
      }
      return out;
    },

    async readBytes(dir, name) {
      return fileObj(dir, name).bytes();
    },

    async writeBytes(dir, name, data) {
      const f = fileObj(dir, name);
      // Ensure parent dir exists before single-write commit.
      dirObj(dir).create({ intermediates: true, idempotent: true });
      await f.write(data);
    },

    async sha256Hex(dir, name) {
      // SDK 58 native async digest avoids copying 256 KB buffers twice in JS.
      const hex = await fileObj(dir, name).digest('SHA-256');
      return hex.toLowerCase();
    },

    async move(fromDir, fromName, toDir, toName) {
      dirObj(toDir).create({ intermediates: true, idempotent: true });
      const src = fileObj(fromDir, fromName);
      const dst = fileObj(toDir, toName);
      // Both dirs live under <document>/arsh/ -> same mount -> atomic rename.
      await src.move(dst, { overwrite: true });
    },

    async deleteIfExists(dir, name) {
      const f = fileObj(dir, name);
      if (f.exists) f.delete();
    },

    async clearDir(dir) {
      const d = dirObj(dir);
      if (!d.exists) return;
      for (const item of d.list()) {
        if (item instanceof File) item.delete();
      }
    },
  };
}
