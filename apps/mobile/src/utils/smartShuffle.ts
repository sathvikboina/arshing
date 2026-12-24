// Phase 2 weighted smart shuffle (ported from KeepsakeViewModel.smartShuffle).
// Base weight 1; favorite +3; never played +3; unplayed >= 14 days +2.
// Returns a new array with no replacement.

export const STALE_UNPLAYED_MS = 14 * 24 * 60 * 60 * 1000;
export const BASE_WEIGHT = 1;
export const FAVORITE_WEIGHT = 3;
export const UNPLAYED_WEIGHT = 3;
export const STALE_UNPLAYED_WEIGHT = 2;

export interface ShuffleCandidate {
  is_favorite?: 0 | 1 | boolean;
  isFavorite?: boolean;
  is_clip_locked?: 0 | 1 | boolean;
  isClipLocked?: boolean;
  played_count?: number;
  last_played_at?: number | null;
}

export interface SmartShuffleOptions {
  now?: number;
  /** Returns a float in [0, 1); injectable for deterministic tests. */
  rng?: () => number;
}


function isFavoriteCandidate(item: ShuffleCandidate): boolean {
  return item.is_favorite === 1 || item.is_favorite === true || item.isFavorite === true;
}

function isLockedCandidate(item: ShuffleCandidate): boolean {
  return (
    item.is_clip_locked === 1 ||
    item.is_clip_locked === true ||
    item.isClipLocked === true
  );
}

export function shuffleWeight(item: ShuffleCandidate, now: number): number {
  let weight = BASE_WEIGHT;
  if (isFavoriteCandidate(item)) weight += FAVORITE_WEIGHT;
  const playedCount = item.played_count ?? 0;
  const lastPlayedAt = item.last_played_at ?? null;
  if (playedCount === 0) {
    weight += UNPLAYED_WEIGHT;
  } else if (
    lastPlayedAt !== null &&
    Number.isFinite(lastPlayedAt) &&
    now - lastPlayedAt >= STALE_UNPLAYED_MS
  ) {
    weight += STALE_UNPLAYED_WEIGHT;
  }
  return weight;
}

export function smartShuffle<T extends ShuffleCandidate>(
  items: readonly T[],
  options: SmartShuffleOptions = {}
): T[] {
  if (items.length <= 1) return [...items];
  const now = options.now ?? Date.now();
  const rng = options.rng ?? Math.random;
  const remaining = [...items];
  const result: T[] = [];

  while (remaining.length > 0) {
    const weights = remaining.map((item) => shuffleWeight(item, now));
    const total = weights.reduce((sum, w) => sum + w, 0);
    let roll = Math.min(total - 1, Math.floor(rng() * total));
    let chosen = 0;
    for (let i = 0; i < weights.length; i += 1) {
      roll -= weights[i];
      if (roll < 0) {
        chosen = i;
        break;
      }
      chosen = i;
    }
    result.push(remaining.splice(chosen, 1)[0]);
  }
  return result;
}


/**
 * Favorites-first Play All ordering: exclude locked keepsakes, then place every
 * unlocked favorite before every unlocked non-favorite. Each group is lightly
 * shuffled with the existing weighted smartShuffle, with no replacement.
 */
export function favoritesFirstShuffle<T extends ShuffleCandidate>(
  items: readonly T[],
  options: SmartShuffleOptions = {}
): T[] {
  const unlocked = items.filter((item) => !isLockedCandidate(item));
  const favorites = unlocked.filter((item) => isFavoriteCandidate(item));
  const others = unlocked.filter((item) => !isFavoriteCandidate(item));
  return [...smartShuffle(favorites, options), ...smartShuffle(others, options)];
}
