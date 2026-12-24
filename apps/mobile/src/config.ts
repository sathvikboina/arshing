// Deployment endpoints. Set via EXPO_PUBLIC_* env vars at build time.
// Supabase is used for Realtime Broadcast/Presence signaling ONLY — zero DB
// tables and zero storage buckets.
export const CONFIG = {
  workerBaseUrl: (
    process.env.EXPO_PUBLIC_WORKER_URL ??
    'https://arsh-control-plane-staging.sathvikboina07.workers.dev'
  ).replace(/\/+$/, ''),
  supabaseUrl:
    process.env.EXPO_PUBLIC_SUPABASE_URL ?? 'https://tpbyitjtxnruhljmtjdx.supabase.co',
  // Supabase publishable key (safe to ship in the mobile client; RLS/realtime
  // policies still gate access — no DB tables or storage buckets are used).
  supabaseAnonKey:
    process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? 'sb_publishable_Je6v_QDiimGksGwyEhnD6Q_6uAggDiJ',
  requestTimeoutMs: 15_000,
} as const;

export const ICE_SERVERS_FALLBACK = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];

/**
 * Solo Demo Mode is an offline QA / Play-review tool, not a production
 * pairing bypass. It must be explicitly enabled at build time and is off by
 * default in release builds.
 */
export function isSoloDemoEnabled(): boolean {
  return process.env.EXPO_PUBLIC_ENABLE_SOLO_DEMO === 'true';
}
