// Ephemeral TURN credentials (Phase 1). The Worker holds the long-lived
// Cloudflare Calls TURN key/API token server-side and mints short-lived
// per-session credentials. Static ExpressTURN credentials are never returned.
export const TURN_CREDENTIAL_TTL_SECONDS = 300;

export interface TurnMintEnv {
  TURN_KEY_ID?: string;
  TURN_API_TOKEN?: string;
}

export interface TurnIceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export type TurnMintResult =
  | { ok: true; iceServers: TurnIceServer[]; ttlSeconds: number }
  | { ok: false; status: 502 | 503; error: 'TURN_UNCONFIGURED' | 'TURN_UPSTREAM_ERROR' };

function hasUrls(value: unknown): value is string | string[] {
  if (typeof value === 'string') return value.trim().length > 0;
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((u) => typeof u === 'string' && u.trim().length > 0)
  );
}

function isTurnEntry(entry: TurnIceServer): boolean {
  const urls = typeof entry.urls === 'string' ? [entry.urls] : entry.urls;
  return urls.some((u) => u.trim().toLowerCase().startsWith('turn:'));
}

/**
 * Accepts either Cloudflare's single object ({ iceServers: { urls, username,
 * credential } }) or an array form and normalizes to the mobile client's
 * array contract. Rejects malformed upstream payloads instead of passing
 * unusable or partial credentials to clients.
 */
export function normalizeIceServers(raw: unknown): TurnIceServer[] | null {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [];
  if (list.length === 0) return null;

  const out: TurnIceServer[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') return null;
    const obj = item as Record<string, unknown>;
    if (!hasUrls(obj.urls)) return null;
    if (obj.username !== undefined && typeof obj.username !== 'string') return null;
    if (obj.credential !== undefined && typeof obj.credential !== 'string') return null;

    const entry: TurnIceServer = {
      urls: obj.urls as string | string[],
      ...(typeof obj.username === 'string' && obj.username.length > 0
        ? { username: obj.username }
        : {}),
      ...(typeof obj.credential === 'string' && obj.credential.length > 0
        ? { credential: obj.credential }
        : {}),
    };
    if (isTurnEntry(entry) && (!entry.username || !entry.credential)) return null;
    out.push(entry);
  }

  return out.some(isTurnEntry) ? out : null;
}

/**
 * Mints short-lived TURN credentials from Cloudflare Calls. Any configuration,
 * network, HTTP, or payload failure fails closed. Quota accounting remains in
 * the Durable Object transaction and is intentionally not refunded.
 */
export async function mintTurnCredentials(
  env: TurnMintEnv,
  fetchImpl: typeof fetch = fetch
): Promise<TurnMintResult> {
  if (!env.TURN_KEY_ID || !env.TURN_API_TOKEN) {
    return { ok: false, status: 503, error: 'TURN_UNCONFIGURED' };
  }

  let response: Response;
  try {
    response = await fetchImpl(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(
        env.TURN_KEY_ID
      )}/credentials/generate`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.TURN_API_TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ ttl: TURN_CREDENTIAL_TTL_SECONDS }),
        signal: AbortSignal.timeout(10_000),
      }
    );
  } catch {
    return { ok: false, status: 502, error: 'TURN_UPSTREAM_ERROR' };
  }

  if (!response.ok) {
    return { ok: false, status: 502, error: 'TURN_UPSTREAM_ERROR' };
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { ok: false, status: 502, error: 'TURN_UPSTREAM_ERROR' };
  }

  const rawIceServers =
    data && typeof data === 'object' && 'iceServers' in data
      ? (data as { iceServers?: unknown }).iceServers
      : undefined;
  const iceServers = normalizeIceServers(rawIceServers);
  if (!iceServers) {
    return { ok: false, status: 502, error: 'TURN_UPSTREAM_ERROR' };
  }

  return { ok: true, iceServers, ttlSeconds: TURN_CREDENTIAL_TTL_SECONDS };
}
