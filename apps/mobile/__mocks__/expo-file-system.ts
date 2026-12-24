// Jest shim for expo-file-system SDK 58 (File / Directory / Paths) backed by a
// real temporary directory on disk so FileStore writes, moves, digests and
// listing exercise actual filesystem behavior.
import * as nodeFs from 'node:fs';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';
import * as nodeCrypto from 'node:crypto';

let rootDir: string | null = null;

function getRoot(): string {
  if (!rootDir) {
    rootDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'arsh-fs-'));
  }
  return rootDir;
}

function toPath(uri: string): string {
  if (uri.startsWith('file://')) {
    try {
      return decodeURIComponent(new URL(uri).pathname);
    } catch {
      return uri.slice('file://'.length);
    }
  }
  return uri;
}

function toUri(p: string): string {
  return `file://${p}`;
}

type Entry = File | Directory;

export class Directory {
  readonly uri: string;
  constructor(...parts: Array<string | Directory | File>) {
    if (parts.length === 0) {
      this.uri = toUri(getRoot());
      return;
    }
    const resolved = parts.map((p) => {
      if (typeof p === 'string') {
        if (p.startsWith('file://')) return toPath(p);
        if (p.startsWith('/')) return p;
        return p;
      }
      return toPath(p.uri);
    });
    this.uri = toUri(nodePath.resolve(...resolved));
  }

  get path(): string {
    return toPath(this.uri);
  }

  get name(): string {
    return nodePath.basename(this.path);
  }

  get exists(): boolean {
    try {
      return nodeFs.statSync(this.path).isDirectory();
    } catch {
      return false;
    }
  }

  create(options?: { intermediates?: boolean; idempotent?: boolean }): void {
    nodeFs.mkdirSync(this.path, { recursive: options?.intermediates ?? false });
  }

  list(): Entry[] {
    if (!this.exists) return [];
    return nodeFs.readdirSync(this.path).map((name) => {
      const full = nodePath.join(this.path, name);
      const st = nodeFs.statSync(full);
      return st.isDirectory()
        ? new Directory(toUri(full))
        : new File(toUri(full));
    });
  }

  delete(): void {
    nodeFs.rmSync(this.path, { recursive: true, force: true });
  }
}

export class File {
  readonly uri: string;
  constructor(...parts: Array<string | Directory | File>) {
    if (parts.length === 0) {
      this.uri = toUri(getRoot());
      return;
    }
    const resolved = parts.map((p) => {
      if (typeof p === 'string') {
        if (p.startsWith('file://')) return toPath(p);
        return p;
      }
      return toPath(p.uri);
    });
    this.uri = toUri(nodePath.resolve(...resolved));
  }

  get path(): string {
    return toPath(this.uri);
  }

  get name(): string {
    return nodePath.basename(this.path);
  }

  get exists(): boolean {
    try {
      return nodeFs.statSync(this.path).isFile();
    } catch {
      return false;
    }
  }

  get size(): number {
    try {
      return nodeFs.statSync(this.path).size;
    } catch {
      return 0;
    }
  }

  get modificationTime(): number | null {
    try {
      return nodeFs.statSync(this.path).mtimeMs;
    } catch {
      return null;
    }
  }

  create(options?: { intermediates?: boolean; overwrite?: boolean }): void {
    nodeFs.mkdirSync(nodePath.dirname(this.path), { recursive: options?.intermediates ?? true });
    if (!options?.overwrite && this.exists) return;
    nodeFs.writeFileSync(this.path, new Uint8Array());
  }

  async write(content: string | Uint8Array, options?: { append?: boolean }): Promise<void> {
    nodeFs.mkdirSync(nodePath.dirname(this.path), { recursive: true });
    const buf =
      typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    if (options?.append && this.exists) nodeFs.appendFileSync(this.path, buf);
    else nodeFs.writeFileSync(this.path, buf);
  }

  async bytes(): Promise<Uint8Array> {
    return new Uint8Array(nodeFs.readFileSync(this.path));
  }

  async digest(algorithm: string): Promise<string> {
    const alg = algorithm.toLowerCase().replace('-', '');
    return nodeCrypto.createHash(alg).update(nodeFs.readFileSync(this.path)).digest('hex');
  }

  async move(destination: Directory | File, options?: { overwrite?: boolean }): Promise<void> {
    const destPath = toPath(destination.uri);
    if (this.exists && !options?.overwrite && nodeFs.existsSync(destPath)) {
      throw new Error('Destination exists');
    }
    nodeFs.mkdirSync(nodePath.dirname(destPath), { recursive: true });
    nodeFs.renameSync(this.path, destPath);
    (this as { uri: string }).uri = toUri(destPath);
  }

  delete(): void {
    nodeFs.rmSync(this.path, { force: true });
  }
}

export const Paths = {
  get document(): Directory {
    const dir = new Directory(toUri(getRoot()));
    if (!dir.exists) dir.create({ intermediates: true, idempotent: true });
    return dir;
  },
  get cache(): Directory {
    return new Directory(toUri(getRoot()));
  },
  availableDiskSpace: Number.MAX_SAFE_INTEGER as number,
};

/** Test helper: force low free-space conditions. */
export function __setAvailableDiskSpace(bytes: number): void {
  Object.defineProperty(Paths, 'availableDiskSpace', {
    configurable: true,
    get: () => bytes,
  });
}

/** Test helper: fresh empty root per test. */
export function __resetFileSystem(): void {
  if (rootDir) {
    try {
      nodeFs.rmSync(rootDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
  rootDir = null;
  Object.defineProperty(Paths, 'availableDiskSpace', {
    configurable: true,
    writable: true,
    value: Number.MAX_SAFE_INTEGER,
  });
}

export function __getRootDir(): string {
  return getRoot();
}

export class FileMode {
  static readonly ReadOnly = 0;
  static readonly WriteOnly = 1;
  static readonly ReadWrite = 2;
}
