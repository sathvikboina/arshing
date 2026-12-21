// HKDF-SHA256 key separation + pairing proof crypto (spec §6, RFC 5869).
// IKM = sharedSecret (32 raw bytes), salt = UTF8(roomId); raw sharedSecret is
// never used directly as an HMAC key.
import QuickCrypto from 'react-native-quick-crypto';

const Buf = QuickCrypto.Buffer;
const textEncoder = new TextEncoder();

export function randomHex(byteLen = 32): string {
  return QuickCrypto.randomBytes(byteLen).toString('hex').toLowerCase();
}

export function randomUuidV4(): string {
  const b = QuickCrypto.randomBytes(16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = b.toString('hex').toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function sha256Hex(input: string | Uint8Array): string {
  return QuickCrypto.createHash('sha256')
    .update(typeof input === 'string' ? input : Buf.from(input))
    .digest('hex')
    .toLowerCase();
}

function hmacSha256Bytes(key: Uint8Array, msg: Uint8Array): Uint8Array {
  const out = QuickCrypto.createHmac('sha256', Buf.from(key))
    .update(Buf.from(msg))
    .digest();
  return new Uint8Array(out);
}

export function hmacSha256Hex(key: Uint8Array, msg: string | Uint8Array): string {
  const bytes = typeof msg === 'string' ? textEncoder.encode(msg) : msg;
  return Buf.from(hmacSha256Bytes(key, bytes)).toString('hex').toLowerCase();
}

/** RFC 5869 HKDF-SHA256 extract + expand for a single 32-byte output block (L = 32). */
export function hkdfSha256_32(ikmHex: string, saltUtf8: string, infoUtf8: string): Uint8Array {
  if (!/^[0-9a-f]{64}$/i.test(ikmHex)) throw new Error('HKDF_IKM_MUST_BE_32_BYTES_HEX');
  const ikm = new Uint8Array(Buf.from(ikmHex, 'hex'));
  const salt = textEncoder.encode(saltUtf8);
  const prk = hmacSha256Bytes(salt, ikm);
  const info = textEncoder.encode(infoUtf8);
  const t1Input = new Uint8Array(info.length + 1);
  t1Input.set(info, 0);
  t1Input[info.length] = 0x01;
  return hmacSha256Bytes(prk, t1Input);
}

export function deriveSignalingKey(sharedSecretHex: string, roomId: string): Uint8Array {
  return hkdfSha256_32(sharedSecretHex, roomId, 'arsh-signaling-hmac-v1');
}

export function deriveSafetyCodeKey(sharedSecretHex: string, roomId: string): Uint8Array {
  return hkdfSha256_32(sharedSecretHex, roomId, 'arsh-safety-code-v1');
}

/** uint32BE(HMAC-SHA256(safetyCodeKey, "display")[0..3]) mod 1,000,000, zero-padded. */
export function computeSafetyDisplayCode(safetyCodeKey: Uint8Array): string {
  const mac = hmacSha256Bytes(safetyCodeKey, textEncoder.encode('display'));
  const num = (((mac[0] << 24) | (mac[1] << 16) | (mac[2] << 8) | mac[3]) >>> 0) % 1_000_000;
  return num.toString().padStart(6, '0');
}

export function computeProofMac(
  safetyCodeKey: Uint8Array,
  roomId: string,
  deviceId: string,
  pairingVersion: number
): string {
  const msg = JSON.stringify(['verify-confirm', roomId, deviceId, pairingVersion]);
  return hmacSha256Hex(safetyCodeKey, msg);
}

export function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function signSignalingPayload(signalingKey: Uint8Array, payload: string): string {
  return hmacSha256Hex(signalingKey, payload);
}
