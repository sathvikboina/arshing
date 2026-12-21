import nodeCrypto from 'node:crypto';
import {
  computeProofMac,
  computeSafetyDisplayCode,
  constantTimeEqualHex,
  deriveSafetyCodeKey,
  deriveSignalingKey,
  hkdfSha256_32,
  randomHex,
  randomUuidV4,
  sha256Hex,
} from '../src/utils/crypto';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

describe('HKDF-SHA256 key separation (RFC 5869)', () => {
  it('matches Node crypto.hkdfSync for the signaling and safety-code keys', () => {
    for (let i = 0; i < 25; i++) {
      const ikmHex = randomHex(32);
      const roomId = randomUuidV4();
      const ikm = Buffer.from(ikmHex, 'hex');
      const salt = Buffer.from(roomId, 'utf8');

      const expectedSignaling = Buffer.from(
        nodeCrypto.hkdfSync('sha256', ikm, salt, Buffer.from('arsh-signaling-hmac-v1'), 32)
      ).toString('hex');
      const expectedSafety = Buffer.from(
        nodeCrypto.hkdfSync('sha256', ikm, salt, Buffer.from('arsh-safety-code-v1'), 32)
      ).toString('hex');

      expect(hex(deriveSignalingKey(ikmHex, roomId))).toBe(expectedSignaling);
      expect(hex(deriveSafetyCodeKey(ikmHex, roomId))).toBe(expectedSafety);
    }
  });

  it('derives distinct keys per info label and per room (salt)', () => {
    const ikm = randomHex(32);
    const roomA = randomUuidV4();
    const roomB = randomUuidV4();
    const sigA = hex(deriveSignalingKey(ikm, roomA));
    const safeA = hex(deriveSafetyCodeKey(ikm, roomA));
    const sigB = hex(deriveSignalingKey(ikm, roomB));
    expect(sigA).not.toBe(safeA);
    expect(sigA).not.toBe(sigB);
    expect(safeA).toHaveLength(64);
  });

  it('rejects a non-32-byte IKM', () => {
    expect(() => hkdfSha256_32('abcd', 'room', 'info')).toThrow('HKDF_IKM_MUST_BE_32_BYTES_HEX');
  });
});

describe('6-digit safety code', () => {
  it('is deterministic, 6 digits, and matches uint32BE(HMAC(key,"display")) mod 1e6', () => {
    const key = deriveSafetyCodeKey(randomHex(32), randomUuidV4());
    const code = computeSafetyDisplayCode(key);
    expect(code).toMatch(/^\d{6}$/);

    const mac = nodeCrypto.createHmac('sha256', Buffer.from(key)).update('display').digest();
    const expected = String(mac.readUInt32BE(0) % 1_000_000).padStart(6, '0');
    expect(code).toBe(expected);
    expect(computeSafetyDisplayCode(key)).toBe(code);
  });

  it('zero-pads small values', () => {
    // Brute-force a roomId whose code starts with 0 (~10% chance each).
    let found = false;
    const ikm = randomHex(32);
    for (let i = 0; i < 500 && !found; i++) {
      const code = computeSafetyDisplayCode(deriveSafetyCodeKey(ikm, randomUuidV4()));
      if (code.startsWith('0')) {
        expect(code).toHaveLength(6);
        found = true;
      }
    }
    expect(found).toBe(true);
  });
});

describe('proofMac', () => {
  it('matches HMAC-SHA256(safetyCodeKey, JSON.stringify(["verify-confirm", roomId, deviceId, pairingVersion]))', () => {
    const key = deriveSafetyCodeKey(randomHex(32), randomUuidV4());
    const roomId = randomUuidV4();
    const deviceId = randomUuidV4();
    const msg = JSON.stringify(['verify-confirm', roomId, deviceId, 3]);
    const expected = nodeCrypto.createHmac('sha256', Buffer.from(key)).update(msg).digest('hex');
    expect(computeProofMac(key, roomId, deviceId, 3)).toBe(expected);
    // Bound to deviceId and pairingVersion
    expect(computeProofMac(key, roomId, randomUuidV4(), 3)).not.toBe(expected);
    expect(computeProofMac(key, roomId, deviceId, 4)).not.toBe(expected);
  });
});

describe('helpers', () => {
  it('randomHex produces lowercase hex of the requested length', () => {
    expect(randomHex(32)).toMatch(/^[0-9a-f]{64}$/);
    expect(randomHex(16)).toMatch(/^[0-9a-f]{32}$/);
  });

  it('randomUuidV4 produces RFC 4122 v4 UUIDs', () => {
    for (let i = 0; i < 50; i++) {
      expect(randomUuidV4()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
  });

  it('sha256Hex matches Node for strings and bytes', () => {
    const s = 'arsh-' + randomHex(8);
    expect(sha256Hex(s)).toBe(nodeCrypto.createHash('sha256').update(s).digest('hex'));
    const bytes = new Uint8Array([1, 2, 3, 250]);
    expect(sha256Hex(bytes)).toBe(nodeCrypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex'));
  });

  it('constantTimeEqualHex compares equal-length digests only', () => {
    const a = randomHex(32);
    expect(constantTimeEqualHex(a, a)).toBe(true);
    expect(constantTimeEqualHex(a, randomHex(32))).toBe(false);
    expect(constantTimeEqualHex(a, a.slice(0, 63))).toBe(false);
  });
});
