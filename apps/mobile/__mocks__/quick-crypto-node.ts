// Jest-only shim: maps react-native-quick-crypto to Node's crypto so the pure
// HKDF / safety-code logic can be verified against RFC 5869 vectors off-device.
import nodeCrypto from 'node:crypto';

const QuickCrypto = {
  Buffer: Buffer,
  randomBytes: (n: number) => nodeCrypto.randomBytes(n),
  createHash: (alg: string) => nodeCrypto.createHash(alg),
  createHmac: (alg: string, key: Buffer | Uint8Array) => nodeCrypto.createHmac(alg, key),
};

export default QuickCrypto;
