import {
  SIGNALING_MAX_SKEW_MS,
  createSignalingEnvelope,
  verifySignalingEnvelope,
} from '../src/services/signalingEnvelope';
import { deriveSignalingKey, randomHex, randomUuidV4 } from '../src/utils/crypto';

const roomId = randomUuidV4();
const sharedSecret = randomHex(32);
const key = deriveSignalingKey(sharedSecret, roomId);
const me = randomUuidV4();
const peer = randomUuidV4();

function memoryNonceStore() {
  const seen = new Set<string>();
  return {
    seen,
    isNonceSeen: (n: string) => seen.has(n),
    rememberNonce: (n: string) => {
      seen.add(n);
    },
  };
}

describe('signaling envelope (HKDF-HMAC, replay protection)', () => {
  it('accepts a valid envelope and returns the parsed body', async () => {
    const store = memoryNonceStore();
    const env = createSignalingEnvelope(key, { kind: 'offer', sdp: 'v=0...' }, peer);
    const res = await verifySignalingEnvelope(env, { signalingKey: key, myDeviceId: me, ...store });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.body).toEqual({ kind: 'offer', sdp: 'v=0...' });
    expect(store.seen.size).toBe(1);
  });

  it('rejects tampered body / mac with INVALID_MAC and does not burn the nonce', async () => {
    const store = memoryNonceStore();
    const env = createSignalingEnvelope(key, { kind: 'offer', sdp: 'v=0...' }, peer);

    const tamperedBody = { ...env, bodyJson: JSON.stringify({ kind: 'offer', sdp: 'v=0;evil' }) };
    expect(await verifySignalingEnvelope(tamperedBody, { signalingKey: key, myDeviceId: me, ...store })).toEqual({
      ok: false,
      reason: 'INVALID_MAC',
    });

    const tamperedTs = { ...env, ts: env.ts + 1 };
    expect(await verifySignalingEnvelope(tamperedTs, { signalingKey: key, myDeviceId: me, ...store })).toEqual({
      ok: false,
      reason: 'INVALID_MAC',
    });

    const tamperedNonce = { ...env, nonce: randomHex(16) };
    expect(await verifySignalingEnvelope(tamperedNonce, { signalingKey: key, myDeviceId: me, ...store })).toEqual({
      ok: false,
      reason: 'INVALID_MAC',
    });

    const tamperedSender = { ...env, senderDeviceId: randomUuidV4() };
    expect(await verifySignalingEnvelope(tamperedSender, { signalingKey: key, myDeviceId: me, ...store })).toEqual({
      ok: false,
      reason: 'INVALID_MAC',
    });

    expect(store.seen.size).toBe(0);
    // The original still verifies after the forged attempts.
    expect((await verifySignalingEnvelope(env, { signalingKey: key, myDeviceId: me, ...store })).ok).toBe(true);
  });

  it('rejects with a different signaling key', async () => {
    const store = memoryNonceStore();
    const env = createSignalingEnvelope(deriveSignalingKey(randomHex(32), roomId), { kind: 'answer', sdp: 'x' }, peer);
    const res = await verifySignalingEnvelope(env, { signalingKey: key, myDeviceId: me, ...store });
    expect(res).toEqual({ ok: false, reason: 'INVALID_MAC' });
  });

  it('rejects stale and future timestamps beyond the 60s skew window', async () => {
    const store = memoryNonceStore();
    const now = 1_800_000_000_000;
    const stale = createSignalingEnvelope(key, { a: 1 }, peer, now - SIGNALING_MAX_SKEW_MS - 1);
    const future = createSignalingEnvelope(key, { a: 1 }, peer, now + SIGNALING_MAX_SKEW_MS + 1);
    expect(await verifySignalingEnvelope(stale, { signalingKey: key, myDeviceId: me, now, ...store })).toEqual({
      ok: false,
      reason: 'STALE_OR_FUTURE_TIMESTAMP',
    });
    expect(await verifySignalingEnvelope(future, { signalingKey: key, myDeviceId: me, now, ...store })).toEqual({
      ok: false,
      reason: 'STALE_OR_FUTURE_TIMESTAMP',
    });
    const edge = createSignalingEnvelope(key, { a: 1 }, peer, now - SIGNALING_MAX_SKEW_MS);
    expect((await verifySignalingEnvelope(edge, { signalingKey: key, myDeviceId: me, now, ...store })).ok).toBe(true);
  });

  it('rejects replayed nonces', async () => {
    const store = memoryNonceStore();
    const env = createSignalingEnvelope(key, { kind: 'candidate' }, peer);
    expect((await verifySignalingEnvelope(env, { signalingKey: key, myDeviceId: me, ...store })).ok).toBe(true);
    expect(await verifySignalingEnvelope(env, { signalingKey: key, myDeviceId: me, ...store })).toEqual({
      ok: false,
      reason: 'REPLAYED_NONCE',
    });
  });

  it('rejects malformed envelopes and envelopes from our own deviceId', async () => {
    const store = memoryNonceStore();
    for (const bad of [null, undefined, 42, 'str', {}, { bodyJson: '{}' }]) {
      expect(await verifySignalingEnvelope(bad, { signalingKey: key, myDeviceId: me, ...store })).toEqual({
        ok: false,
        reason: 'MALFORMED_ENVELOPE',
      });
    }
    const self = createSignalingEnvelope(key, { a: 1 }, me);
    expect(await verifySignalingEnvelope(self, { signalingKey: key, myDeviceId: me, ...store })).toEqual({
      ok: false,
      reason: 'MALFORMED_ENVELOPE',
    });
  });
});
