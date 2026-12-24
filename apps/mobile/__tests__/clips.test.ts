import { clipFileUri, isPlayable, toPlayable } from '../src/utils/clips';
import type { ClipRow } from '../src/types/models';

function makeClip(overrides: Partial<ClipRow> = {}): ClipRow {
  return {
    id: 'clip-1',
    direction: 'received',
    created_at: 1_700_000_000_000,
    duration_ms: 2500,
    context_tag: 'Morning',
    memory_note: 'Hi',
    local_uri: 'file:///arsh/vault/clip-1.m4a',
    file_size_bytes: 12000,
    audio_sha256: 'abc',
    audio_state: 'present',
    transfer_state: 'delivered',
    delivered_at: 1_700_000_001_000,
    received_at: 1_700_000_001_000,
    attempt_count: 1,
    next_retry_at: null,
    last_error: null,
    is_favorite: 1,
    played_count: 2,
    last_played_at: 1_700_000_002_000,
    mood_tag: 'BIG_KISS',
    time_of_day_tag: 'Morning',
    is_clip_locked: 0,
    ...overrides,
  };
}

describe('clip helpers', () => {
  test('clipFileUri builds the vault m4a path', () => {
    expect(clipFileUri('abc-123')).toContain('arsh/vault/abc-123.m4a');
  });

  test('isPlayable only allows present clips with a local_uri', () => {
    expect(isPlayable(makeClip())).toBe(true);
    expect(isPlayable(makeClip({ audio_state: 'missing' }))).toBe(false);
    expect(isPlayable(makeClip({ audio_state: 'reclaimed' }))).toBe(false);
    expect(isPlayable(makeClip({ local_uri: null }))).toBe(false);
  });

  test('toPlayable maps fields and derives uri from clip id', () => {
    const playable = toPlayable(makeClip({ id: 'xyz', is_clip_locked: 1 }));
    expect(playable.id).toBe('xyz');
    expect(playable.uri).toBe(clipFileUri('xyz'));
    expect(playable.is_favorite).toBe(1);
    expect(playable.played_count).toBe(2);
    expect(playable.is_clip_locked).toBe(1);
  });
});
