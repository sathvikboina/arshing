// Android Keystore registry (spec §3.1). Secrets and crash-recovery saga states
// live exclusively here — never in SQLite, logs, or .arshbak backups.
import * as SecureStore from 'expo-secure-store';
import type { PendingPairing, PendingRegistration, PendingRelink } from '../types/models';

export const KEYS = {
  ROOM_ID: 'arsh_room_id',
  SHARED_SECRET: 'arsh_shared_secret',
  DEVICE_TOKEN: 'arsh_device_token',
  DEVICE_ID: 'arsh_device_id',
  ACTIVE_INVITE: 'arsh_active_invite',
  PENDING_REG: 'arsh_pending_registration',
  PENDING_PAIR: 'arsh_pending_pairing',
  PENDING_RELINK: 'arsh_pending_relink',
} as const;

// Safe ceiling below the ~2 KB Android SecureStore value limit; PendingRelink
// is chunked unconditionally (Phase 0 spike measures the exact cap).
const CHUNK_SIZE = 1200;

async function setChunkedJson(baseKey: string, value: unknown): Promise<void> {
  const raw = JSON.stringify(value);
  const parts: string[] = [];
  for (let i = 0; i < raw.length; i += CHUNK_SIZE) parts.push(raw.slice(i, i + CHUNK_SIZE));
  for (let i = 0; i < parts.length; i++) {
    await SecureStore.setItemAsync(`${baseKey}_p${i}`, parts[i]);
  }
  await SecureStore.setItemAsync(`${baseKey}_n`, String(parts.length));
}

async function getChunkedJson<T>(baseKey: string): Promise<T | null> {
  const countStr = await SecureStore.getItemAsync(`${baseKey}_n`);
  if (!countStr) return null;
  const count = Number(countStr);
  if (!Number.isInteger(count) || count < 0 || count > 64) return null;
  let buf = '';
  for (let i = 0; i < count; i++) {
    const part = await SecureStore.getItemAsync(`${baseKey}_p${i}`);
    if (part === null) return null;
    buf += part;
  }
  try {
    return JSON.parse(buf) as T;
  } catch {
    return null;
  }
}

async function deleteChunkedJson(baseKey: string): Promise<void> {
  const countStr = await SecureStore.getItemAsync(`${baseKey}_n`);
  if (countStr) {
    const count = Number(countStr);
    if (Number.isInteger(count) && count >= 0 && count <= 64) {
      for (let i = 0; i < count; i++) await SecureStore.deleteItemAsync(`${baseKey}_p${i}`);
    }
    await SecureStore.deleteItemAsync(`${baseKey}_n`);
  }
  await SecureStore.deleteItemAsync(baseKey);
}

function parseJson<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export const Keystore = {
  get: (key: string) => SecureStore.getItemAsync(key),
  set: (key: string, val: string) => SecureStore.setItemAsync(key, val),
  del: (key: string) => SecureStore.deleteItemAsync(key),

  // --- permanent active pairing keys ---
  getDeviceId: () => SecureStore.getItemAsync(KEYS.DEVICE_ID),
  setDeviceId: (id: string) => SecureStore.setItemAsync(KEYS.DEVICE_ID, id),
  getRoomId: () => SecureStore.getItemAsync(KEYS.ROOM_ID),
  getSharedSecret: () => SecureStore.getItemAsync(KEYS.SHARED_SECRET),
  getDeviceToken: () => SecureStore.getItemAsync(KEYS.DEVICE_TOKEN),
  getActiveInvite: () => SecureStore.getItemAsync(KEYS.ACTIVE_INVITE),
  setActiveInvite: (invite: string) => SecureStore.setItemAsync(KEYS.ACTIVE_INVITE, invite),
  clearActiveInvite: () => SecureStore.deleteItemAsync(KEYS.ACTIVE_INVITE),

  async commitActivePairing(p: {
    roomId: string;
    sharedSecret: string;
    deviceToken: string;
    deviceId: string;
  }): Promise<void> {
    await SecureStore.setItemAsync(KEYS.ROOM_ID, p.roomId);
    await SecureStore.setItemAsync(KEYS.SHARED_SECRET, p.sharedSecret);
    await SecureStore.setItemAsync(KEYS.DEVICE_TOKEN, p.deviceToken);
    await SecureStore.setItemAsync(KEYS.DEVICE_ID, p.deviceId);
  },

  async clearActivePairing(): Promise<void> {
    await SecureStore.deleteItemAsync(KEYS.ROOM_ID);
    await SecureStore.deleteItemAsync(KEYS.SHARED_SECRET);
    await SecureStore.deleteItemAsync(KEYS.DEVICE_TOKEN);
    await SecureStore.deleteItemAsync(KEYS.ACTIVE_INVITE);
  },

  // --- crash-recovery sagas ---
  setPendingReg: (p: PendingRegistration) =>
    SecureStore.setItemAsync(KEYS.PENDING_REG, JSON.stringify(p)),
  getPendingReg: async (): Promise<PendingRegistration | null> =>
    parseJson<PendingRegistration>(await SecureStore.getItemAsync(KEYS.PENDING_REG)),
  clearPendingReg: () => SecureStore.deleteItemAsync(KEYS.PENDING_REG),

  setPendingPair: (p: PendingPairing) =>
    SecureStore.setItemAsync(KEYS.PENDING_PAIR, JSON.stringify(p)),
  getPendingPair: async (): Promise<PendingPairing | null> =>
    parseJson<PendingPairing>(await SecureStore.getItemAsync(KEYS.PENDING_PAIR)),
  clearPendingPair: () => SecureStore.deleteItemAsync(KEYS.PENDING_PAIR),

  setPendingRelink: (p: PendingRelink) => setChunkedJson(KEYS.PENDING_RELINK, p),
  getPendingRelink: () => getChunkedJson<PendingRelink>(KEYS.PENDING_RELINK),
  clearPendingRelink: () => deleteChunkedJson(KEYS.PENDING_RELINK),
};
