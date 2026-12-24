import { File, Paths } from 'expo-file-system';
import type { PlayableClip } from '../services/audio';
import type { ClipRow } from '../types/models';

export function clipFileUri(id: string): string {
  return new File(Paths.document, 'arsh', 'vault', `${id}.m4a`).uri;
}

export function isPlayable(clip: ClipRow): boolean {
  return clip.audio_state === 'present' && clip.local_uri !== null;
}

export function toPlayable(clip: ClipRow): PlayableClip {
  return {
    id: clip.id,
    uri: clipFileUri(clip.id),
    is_favorite: clip.is_favorite,
    played_count: clip.played_count,
    last_played_at: clip.last_played_at,
    audio_state: clip.audio_state,
    is_clip_locked: clip.is_clip_locked,
  };
}
