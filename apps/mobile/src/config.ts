// Deployment endpoints. Set via EXPO_PUBLIC_* env vars at build time.
// Supabase is used for Realtime Broadcast/Presence signaling ONLY — zero DB
// tables and zero storage buckets.
export const CONFIG = {
  workerBaseUrl: (process.env.EXPO_PUBLIC_WORKER_URL ?? 'https://arsh-control-plane-staging.example.workers.dev').replace(/\/+$/, ''),
  supabaseUrl: process.env.EXPO_PUBLIC_SUPABASE_URL ?? '',
  supabaseAnonKey: process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? '',
  requestTimeoutMs: 15_000,
} as const;

export const ICE_SERVERS_FALLBACK = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' },
];
