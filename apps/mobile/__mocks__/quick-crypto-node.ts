// Jest-only shim: maps react-native-quick-crypto to Node's crypto so the pure
// HKDF / safety-code / .arshbak crypto can be verified against RFC/NIST vectors
// off-device.
import nodeCrypto from 'node:crypto';

const QuickCrypto = {
  Buffer: Buffer,
  randomBytes: (n: number) => nodeCrypto.randomBytes(n),
  createHash: (alg: string) => nodeCrypto.createHash(alg),
  createHmac: (alg: string, key: Buffer | Uint8Array) => nodeCrypto.createHmac(alg, key),
  pbkdf2Sync: (
    password: Buffer | Uint8Array | string,
    salt: Buffer | Uint8Array | string,
    iterations: number,
    keylen: number,
    digest: string
  ) => nodeCrypto.pbkdf2Sync(password as never, salt as never, iterations, keylen, digest),
  createCipheriv: (
    algorithm: string,
    key: Buffer | Uint8Array,
    iv: Buffer | Uint8Array,
    options?: unknown
  ) => nodeCrypto.createCipheriv(algorithm as never, key as never, iv as never, options as never),
  createDecipheriv: (
    algorithm: string,
    key: Buffer | Uint8Array,
    iv: Buffer | Uint8Array,
    options?: unknown
  ) => nodeCrypto.createDecipheriv(algorithm as never, key as never, iv as never, options as never),
};

export default QuickCrypto;
