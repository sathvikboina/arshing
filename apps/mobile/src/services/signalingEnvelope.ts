// HMAC-authenticated Supabase Realtime signaling envelope (spec §2, §6, §7).
// Pure functions — no Supabase/WebRTC imports — so this is unit-testable.
import { constantTimeEqualHex, hmacSha256Hex, randomHex } from '../utils/crypto';

export const SIGNALING_MAX_SKEW_MS = 60_000;

export interface SignalingEnvelope {
  bodyJson: string;
  nonce: string;
  ts: number;
  senderDeviceId: string;
  mac: string;
}

const HEX_32 = /^[0-9a-f]{32}$/;
const HEX_64 = /^[0-9a-f]{64}$/;

/** MAC covers ts, nonce, sender and body so none of them can be tampered or replayed with a fresh nonce. */
export function signalingMacInput(ts: number, nonce: string, senderDeviceId: string, bodyJson: string): string {
  return JSON.stringify([ts, nonce, senderDeviceId, bodyJson]);
}

export function createSignalingEnvelope(
  signalingKey: Uint8Array,
  body: unknown,
  senderDeviceId: string,
  now: number = Date.now(),
  nonce: string = randomHex(16)
): SignalingEnvelope {
  const bodyJson = JSON.stringify(body);
  const mac = hmacSha256Hex(signalingKey, signalingMacInput(now, nonce, senderDeviceId, bodyJson));
  return { bodyJson, nonce, ts: now, senderDeviceId, mac };
}

export type EnvelopeRejection =
  | 'MALFORMED_ENVELOPE'
  | 'STALE_OR_FUTURE_TIMESTAMP'
  | 'REPLAYED_NONCE'
  | 'INVALID_MAC';

export interface VerifyEnvelopeContext {
  signalingKey: Uint8Array;
  myDeviceId: string;
  now?: number;
  maxSkewMs?: number;
  isNonceSeen: (nonce: string) => boolean | Promise<boolean>;
  rememberNonce: (nonce: string) => void | Promise<void>;
}

export type VerifyEnvelopeResult =
  | { ok: true; envelope: SignalingEnvelope; body: unknown }
  | { ok: false; reason: EnvelopeRejection };

function isWellFormed(env: unknown): env is SignalingEnvelope {
  if (typeof env !== 'object' || env === null) return false;
  const e = env as Record<string, unknown>;
  return (
    typeof e.bodyJson === 'string' &&
    e.bodyJson.length > 0 &&
    typeof e.nonce === 'string' &&
    HEX_32.test(e.nonce) &&
    typeof e.ts === 'number' &&
    Number.isFinite(e.ts) &&
    typeof e.senderDeviceId === 'string' &&
    typeof e.mac === 'string' &&
    HEX_64.test(e.mac)
  );
}

/**
 * Verify order: shape -> timestamp skew -> replay nonce -> HMAC. Nothing is
 * remembered unless the MAC is valid, so forged envelopes cannot burn nonces.
 */
export async function verifySignalingEnvelope(
  env: unknown,
  ctx: VerifyEnvelopeContext
): Promise<VerifyEnvelopeResult> {
  if (!isWellFormed(env)) return { ok: false, reason: 'MALFORMED_ENVELOPE' };

  const now = ctx.now ?? Date.now();
  const maxSkew = ctx.maxSkewMs ?? SIGNALING_MAX_SKEW_MS;
  if (Math.abs(now - env.ts) > maxSkew) return { ok: false, reason: 'STALE_OR_FUTURE_TIMESTAMP' };
  if (env.senderDeviceId === ctx.myDeviceId) return { ok: false, reason: 'MALFORMED_ENVELOPE' };

  const expectedMac = hmacSha256Hex(
    ctx.signalingKey,
    signalingMacInput(env.ts, env.nonce, env.senderDeviceId, env.bodyJson)
  );
  if (!constantTimeEqualHex(expectedMac, env.mac)) return { ok: false, reason: 'INVALID_MAC' };

  if (await ctx.isNonceSeen(env.nonce)) return { ok: false, reason: 'REPLAYED_NONCE' };
  await ctx.rememberNonce(env.nonce);

  let body: unknown;
  try {
    body = JSON.parse(env.bodyJson);
  } catch {
    return { ok: false, reason: 'MALFORMED_ENVELOPE' };
  }
  return { ok: true, envelope: env, body };
}
