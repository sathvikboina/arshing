// Shared Phase 2 test helpers: real SQLite (node:sqlite shim), real temp-dir
// FileStore (expo-file-system shim), and an in-memory ordered DataChannel pair.
import { __resetFileSystem, __setAvailableDiskSpace, __getRootDir } from '../__mocks__/expo-file-system';
import { openDatabaseAsync } from '../__mocks__/expo-sqlite';
import {
  createArshDbApi,
  type ArshDbApi,
} from '../src/storage/db';
import { createExpoFileStore, ensureAppDirectories, type FileStore } from '../src/storage/fs';
import { createTransferDb, TransferEngine, type TransferDb } from '../src/services/transfer';
import {
  createManifestDb,
  ManifestSyncService,
  type ManifestDb,
} from '../src/services/manifestSync';
import {
  WIRE_PROTOCOL_VERSION,
  type ControlFrame,
  type SharedClipMetadata,
  type SyncDataChannel,
} from '../src/types/models';
import { parseControlFrame } from '../src/utils/protocol';
import { randomUuidV4, sha256Hex } from '../src/utils/crypto';
import * as nodeFs from 'node:fs';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';
import * as nodeCrypto from 'node:crypto';

export { __resetFileSystem, __setAvailableDiskSpace, __getRootDir };

export interface Phone {
  api: ArshDbApi;
  transferDb: TransferDb;
  manifestDb: ManifestDb;
}

export async function makePhone(name: string, verified = true): Promise<Phone> {
  const raw = await openDatabaseAsync(':memory:');
  const api = await createArshDbApi(raw as never);
  await api.upsertCoupleProfile({
    myName: name,
    partnerName: 'Partner',
    partnerDeviceId: randomUuidV4(),
    verificationState: verified ? 'verified' : 'unverified',
    pairedAt: 1_700_000_000_000,
  });
  return {
    api,
    transferDb: createTransferDb(api),
    manifestDb: createManifestDb(api),
  };
}

export function freshFileStore(): FileStore {
  __resetFileSystem();
  ensureAppDirectories();
  return createExpoFileStore();
}

/** Two-phone tests need two independent app-private roots. */
export function makeIsolatedFileStore(initialFreeBytes = Number.MAX_SAFE_INTEGER): {
  fs: FileStore;
  setFreeBytes: (n: number) => void;
  rootDir: string;
} {
  const rootDir = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'arsh-iso-'));
  let freeBytes = initialFreeBytes;
  const dirNames = ['vault', 'kisses', 'tmp/transfers', 'restore_staging', 'quarantine'] as const;
  const dirPath = (dir: string) => nodePath.join(rootDir, 'arsh', ...dir.split('/'));
  const filePath = (dir: string, name: string) => nodePath.join(dirPath(dir), name);
  for (const d of dirNames) nodeFs.mkdirSync(dirPath(d), { recursive: true });

  const fs: FileStore = {
    async getFreeDiskBytes() {
      return freeBytes;
    },
    async exists(dir, name) {
      return nodeFs.existsSync(filePath(dir, name));
    },
    async stat(dir, name) {
      try {
        const st = nodeFs.statSync(filePath(dir, name));
        return { name, sizeBytes: st.size, mtimeMs: st.mtimeMs };
      } catch {
        return null;
      }
    },
    async list(dir) {
      const p = dirPath(dir);
      if (!nodeFs.existsSync(p)) return [];
      return nodeFs
        .readdirSync(p)
        .filter((name) => nodeFs.statSync(nodePath.join(p, name)).isFile())
        .map((name) => {
          const st = nodeFs.statSync(nodePath.join(p, name));
          return { name, sizeBytes: st.size, mtimeMs: st.mtimeMs };
        });
    },
    async readBytes(dir, name) {
      return new Uint8Array(nodeFs.readFileSync(filePath(dir, name)));
    },
    async writeBytes(dir, name, data) {
      nodeFs.mkdirSync(dirPath(dir), { recursive: true });
      nodeFs.writeFileSync(filePath(dir, name), Buffer.from(data));
    },
    async sha256Hex(dir, name) {
      return nodeCrypto.createHash('sha256').update(nodeFs.readFileSync(filePath(dir, name))).digest('hex');
    },
    async move(fromDir, fromName, toDir, toName) {
      nodeFs.mkdirSync(dirPath(toDir), { recursive: true });
      nodeFs.renameSync(filePath(fromDir, fromName), filePath(toDir, toName));
    },
    async deleteIfExists(dir, name) {
      nodeFs.rmSync(filePath(dir, name), { force: true });
    },
    async clearDir(dir) {
      const p = dirPath(dir);
      if (!nodeFs.existsSync(p)) return;
      for (const name of nodeFs.readdirSync(p)) {
        nodeFs.rmSync(nodePath.join(p, name), { force: true, recursive: true });
      }
    },
  };
  return { fs, setFreeBytes: (n: number) => (freeBytes = n), rootDir };
}

export class FakeChannel implements SyncDataChannel {
  readyState: 'connecting' | 'open' | 'closing' | 'closed' = 'open';
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 65_536;
  sent: Array<string | Uint8Array> = [];
  onSend?: (data: string | Uint8Array) => void;
  private listeners: Record<string, Set<() => void>> = {
    bufferedamountlow: new Set(),
    close: new Set(),
    error: new Set(),
  };

  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 'open') throw new Error('CHANNEL_NOT_OPEN');
    let normalized: string | Uint8Array;
    if (typeof data === 'string') normalized = data;
    else if (data instanceof ArrayBuffer) normalized = new Uint8Array(data.slice(0));
    else normalized = new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    this.sent.push(normalized);
    this.onSend?.(normalized);
  }

  addEventListener(type: 'bufferedamountlow' | 'close' | 'error', cb: () => void): void {
    this.listeners[type].add(cb);
  }

  removeEventListener(type: 'bufferedamountlow' | 'close' | 'error', cb: () => void): void {
    this.listeners[type].delete(cb);
  }

  close(): void {
    this.readyState = 'closed';
    for (const cb of [...this.listeners.close]) cb();
  }

  emitLow(): void {
    for (const cb of [...this.listeners.bufferedamountlow]) cb();
  }

  sentFrames(): ControlFrame[] {
    const out: ControlFrame[] = [];
    for (const item of this.sent) {
      if (typeof item === 'string') {
        const parsed = parseControlFrame(item);
        if (parsed) out.push(parsed);
      }
    }
    return out;
  }
}

/** Serializes inbound dispatch so a chunk can never overtake CLIP_META. */
export function makeTransferDispatcher(engine: TransferEngine): (data: string | Uint8Array) => void {
  let chain: Promise<void> = Promise.resolve();
  return (data) => {
    chain = chain
      .then(async () => {
        if (typeof data === 'string') {
          const frame = parseControlFrame(data);
          if (frame) await engine.handleControlFrame(frame);
        } else {
          await engine.handleBinaryFrame(data);
        }
      })
      .catch(() => undefined);
  };
}

/** Wires two engines through ordered fake channels (bidirectional). */
export function wireEngines(
  engineA: TransferEngine,
  engineB: TransferEngine
): { dcA: FakeChannel; dcB: FakeChannel } {
  const dcA = new FakeChannel();
  const dcB = new FakeChannel();
  const dispatchToB = makeTransferDispatcher(engineB);
  const dispatchToA = makeTransferDispatcher(engineA);
  dcA.onSend = (data) => dispatchToB(data);
  dcB.onSend = (data) => dispatchToA(data);
  engineA.attachChannel(dcA);
  engineB.attachChannel(dcB);
  return { dcA, dcB };
}

export function makeMetadata(
  overrides: Partial<SharedClipMetadata> = {}
): SharedClipMetadata {
  return {
    id: randomUuidV4(),
    originDirection: 'sent_by_sender',
    createdAt: 1_700_000_000_000,
    durationMs: 4_200,
    fileSizeBytes: 1_000,
    checksumSha256: sha256Hex('audio'),
    contextTag: 'Evening',
    memoryNote: 'Hello',
    deliveredAt: null,
    receivedAt: null,
    peerHasPlayableAudio: true,
    ...overrides,
  };
}

/** Inserts a clip row and writes its vault file. */
export async function seedSentClip(
  phone: Phone,
  fs: FileStore,
  opts: { bytes?: Uint8Array; note?: string | null; id?: string; createdAt?: number } = {}
): Promise<{ id: string; bytes: Uint8Array; checksum: string }> {
  const id = opts.id ?? randomUuidV4();
  const bytes = opts.bytes ?? new Uint8Array(2_000).map((_, i) => i % 251);
  const checksum = sha256Hex(bytes);
  await fs.writeBytes('vault', `${id}.m4a`, bytes);
  await phone.api.insertRecordedClip({
    id,
    fileSizeBytes: bytes.byteLength,
    durationMs: 4_000,
    checksumSha256: checksum,
    contextTag: 'Evening',
    memoryNote: opts.note ?? null,
    createdAt: opts.createdAt ?? 1_700_000_000_000,
  });
  return { id, bytes, checksum };
}

export function waitFor(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4_000,
  intervalMs = 10
): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = async () => {
      let ok = false;
      try {
        ok = await predicate();
      } catch {
        ok = false;
      }
      if (ok) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error('waitFor timeout'));
      setTimeout(tick, intervalMs);
    };
    void tick();
  });
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function absPath(...parts: string[]): string {
  return nodePath.join(__getRootDir(), 'arsh', ...parts);
}

export function setMtime(path: string, ms: number): void {
  nodeFs.utimesSync(path, ms / 1000, ms / 1000);
}

export interface ManifestHarness {
  service: ManifestSyncService;
  sent: string[];
  frames: ControlFrame[];
}

export function makeManifestHarness(
  phone: Phone,
  opts: {
    onWantIds?: (ids: string[]) => void;
    relink?: (entries: SharedClipMetadata[]) => Promise<string[]>;
    now?: () => number;
  } = {}
): ManifestHarness {
  const sent: string[] = [];
  const frames: ControlFrame[] = [];
  const service = new ManifestSyncService(
    phone.manifestDb,
    (json) => {
      sent.push(json);
      const parsed = parseControlFrame(json);
      if (parsed) frames.push(parsed);
    },
    opts.onWantIds ?? (() => undefined),
    {
      onQuarantineRelinkAttempt: opts.relink,
      now: opts.now,
    }
  );
  return { service, sent, frames };
}

export { WIRE_PROTOCOL_VERSION };
