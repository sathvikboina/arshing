import {
  MAX_AUDIO_CHUNK_BYTES,
  MAX_BINARY_FRAME_BYTES,
  MIN_BINARY_FRAME_BYTES,
} from '../src/types/models';
import { decodeBinaryFrame, encodeBinaryFrame, extractFrameId } from '../src/utils/protocol';

const id = '3f1c2a4e-5b6d-4c7e-8f90-123456789abc';
const otherId = '11111111-2222-4333-8444-555555555555';

describe('binary audio frame codec (spec §7.1)', () => {
  it('encodes [0x01][36B id][chunk] and decodes byte-exactly', () => {
    const chunk = new Uint8Array(MAX_AUDIO_CHUNK_BYTES).map((_, i) => i % 251);
    const enc = encodeBinaryFrame(id, chunk);
    expect(enc.ok).toBe(true);
    if (!enc.ok) return;
    expect(enc.frame.byteLength).toBe(MAX_BINARY_FRAME_BYTES);
    expect(enc.frame[0]).toBe(0x01);
    expect(Buffer.from(enc.frame.subarray(1, 37)).toString('ascii')).toBe(id);

    const dec = decodeBinaryFrame(enc.frame);
    expect(dec.ok).toBe(true);
    if (!dec.ok) return;
    expect(dec.id).toBe(id);
    expect(dec.version).toBe(1);
    expect(Buffer.from(dec.chunk).equals(Buffer.from(chunk))).toBe(true);
  });

  it('accepts the 1-byte minimum payload (38-byte frame) and rejects 0 bytes', () => {
    const enc = encodeBinaryFrame(id, new Uint8Array([7]));
    expect(enc.ok).toBe(true);
    if (enc.ok) {
      expect(enc.frame.byteLength).toBe(MIN_BINARY_FRAME_BYTES);
      const dec = decodeBinaryFrame(enc.frame);
      expect(dec.ok).toBe(true);
      if (dec.ok) expect(Array.from(dec.chunk)).toEqual([7]);
    }
    expect(encodeBinaryFrame(id, new Uint8Array(0)).ok).toBe(false);
    expect(encodeBinaryFrame(id, new Uint8Array(MAX_AUDIO_CHUNK_BYTES + 1)).ok).toBe(false);
  });

  it('rejects path-traversal / non-UUIDv4 ids on encode', () => {
    for (const bad of ['../evil', '../../etc/passwd', 'not-a-uuid', '', id.toUpperCase() + 'x', '3f1c2a4e-5b6d-1c7e-8f90-123456789abc']) {
      expect(encodeBinaryFrame(bad, new Uint8Array([1])).ok).toBe(false);
    }
  });

  it('rejects frames that are too short, too long, or have a wrong version byte', () => {
    const enc = encodeBinaryFrame(id, new Uint8Array([1, 2, 3]));
    if (!enc.ok) throw new Error('encode failed');

    expect(decodeBinaryFrame(enc.frame.subarray(0, 37))).toEqual({ ok: false, error: 'INVALID_FRAME', id: null });

    const tooLong = new Uint8Array(MAX_BINARY_FRAME_BYTES + 1);
    tooLong.set(enc.frame);
    tooLong[0] = 0x01;
    expect(decodeBinaryFrame(tooLong).ok).toBe(false);

    const wrongVersion = new Uint8Array(enc.frame);
    wrongVersion[0] = 0x02;
    expect(decodeBinaryFrame(wrongVersion)).toEqual({ ok: false, error: 'INVALID_FRAME', id: null });
  });

  it('rejects frames whose id bytes are not ASCII UUIDv4', () => {
    const enc = encodeBinaryFrame(id, new Uint8Array([9]));
    if (!enc.ok) throw new Error('encode failed');
    const evil = new Uint8Array(enc.frame);
    evil.set(Buffer.from('../evil'.padEnd(36, ' '), 'ascii'), 1);
    expect(decodeBinaryFrame(evil)).toEqual({ ok: false, error: 'INVALID_FRAME', id: null });
    expect(extractFrameId(evil)).toBeNull();
  });

  it('extractFrameId correlates NACKs for valid frames only', () => {
    const enc = encodeBinaryFrame(otherId, new Uint8Array([5]));
    if (!enc.ok) throw new Error('encode failed');
    expect(extractFrameId(enc.frame)).toBe(otherId);
  });
});
