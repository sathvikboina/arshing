// Binary audio frame codec (spec §7.1): [1B ver=0x01][36B ASCII UUIDv4][1..16384B chunk]
import {
  MAX_AUDIO_CHUNK_BYTES,
  MAX_BINARY_FRAME_BYTES,
  MIN_BINARY_FRAME_BYTES,
  WIRE_PROTOCOL_VERSION,
} from '../types/models';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type EncodeFrameResult = { ok: true; frame: Uint8Array } | { ok: false; error: string };
export type DecodeFrameResult =
  | { ok: true; version: number; id: string; chunk: Uint8Array }
  | { ok: false; error: 'INVALID_FRAME'; id: string | null };

export function encodeBinaryFrame(id: string, chunk: Uint8Array): EncodeFrameResult {
  if (!UUID_V4.test(id)) return { ok: false, error: 'INVALID_CLIP_ID' };
  if (chunk.byteLength < 1 || chunk.byteLength > MAX_AUDIO_CHUNK_BYTES) {
    return { ok: false, error: 'INVALID_CHUNK_SIZE' };
  }
  const frame = new Uint8Array(MIN_BINARY_FRAME_BYTES - 1 + chunk.byteLength);
  frame[0] = WIRE_PROTOCOL_VERSION;
  for (let i = 0; i < 36; i++) frame[1 + i] = id.charCodeAt(i);
  frame.set(chunk, 37);
  return { ok: true, frame };
}

/** Best-effort extraction of the 36-byte ASCII id (for NACK correlation). */
export function extractFrameId(frame: Uint8Array): string | null {
  if (frame.byteLength < MIN_BINARY_FRAME_BYTES) return null;
  let id = '';
  for (let i = 1; i <= 36; i++) {
    const c = frame[i];
    if (c < 0x20 || c > 0x7e) return null;
    id += String.fromCharCode(c);
  }
  return UUID_V4.test(id) ? id.toLowerCase() : null;
}

export function decodeBinaryFrame(frame: Uint8Array): DecodeFrameResult {
  if (frame.byteLength < MIN_BINARY_FRAME_BYTES || frame.byteLength > MAX_BINARY_FRAME_BYTES) {
    return { ok: false, error: 'INVALID_FRAME', id: null };
  }
  if (frame[0] !== WIRE_PROTOCOL_VERSION) {
    return { ok: false, error: 'INVALID_FRAME', id: null };
  }
  const id = extractFrameId(frame);
  if (id === null) return { ok: false, error: 'INVALID_FRAME', id: null };
  return { ok: true, version: frame[0], id, chunk: frame.subarray(37) };
}
