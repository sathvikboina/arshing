// Jest shim for expo-secure-store: an in-memory map with the async API used by
// src/storage/keystore.ts (including chunked PendingRelink values).
const store = new Map<string, string>();

export async function getItemAsync(key: string): Promise<string | null> {
  return store.has(key) ? (store.get(key) as string) : null;
}

export async function setItemAsync(key: string, value: string): Promise<void> {
  store.set(key, value);
}

export async function deleteItemAsync(key: string): Promise<void> {
  store.delete(key);
}

/** Test helper: clear all SecureStore entries between tests. */
export function __resetSecureStore(): void {
  store.clear();
}
