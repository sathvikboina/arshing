// Phase 2 keepsake metadata helpers (ported from BrandConfig.kt + KissEntity.kt
// of the archived reference). Pure functions, safe to import in tests.
import {
  MOOD_TAGS,
  TIME_OF_DAY_TAGS,
  type MoodTag,
  type TimeOfDayTag,
} from '../types/models';

export {
  formatFriendlyTimestamp,
  formatTimestamp,
  formatWhen,
} from './time';

export const DEFAULT_MOOD_TAG: MoodTag = 'BIG_KISS';

export const MOOD_TAG_META: Record<MoodTag, { label: string; emoji: string }> = {
  GOODNIGHT: { label: 'Goodnight', emoji: '🌙' },
  BIG_KISS: { label: 'Big Kiss', emoji: '💋' },
  MISS_YOU: { label: 'Miss You', emoji: '💌' },
  GIGGLES: { label: 'Giggles', emoji: '😊' },
  MORNING: { label: 'Morning', emoji: '☀️' },
  FOREVER: { label: 'Forever', emoji: '🤍' },
};

export const TIME_OF_DAY_META: Record<TimeOfDayTag, { label: string }> = {
  Morning: { label: 'Morning' },
  Afternoon: { label: 'Afternoon' },
  Evening: { label: 'Evening' },
  'Late Night': { label: 'Late Night' },
};

export function isMoodTag(value: unknown): value is MoodTag {
  return typeof value === 'string' && (MOOD_TAGS as readonly string[]).includes(value);
}

export function normalizeMoodTag(value: unknown): MoodTag {
  return isMoodTag(value) ? value : DEFAULT_MOOD_TAG;
}

export function isTimeOfDayTag(value: unknown): value is TimeOfDayTag {
  return typeof value === 'string' && (TIME_OF_DAY_TAGS as readonly string[]).includes(value);
}

export function normalizeTimeOfDayTag(value: unknown, fallbackAtMs = Date.now()): TimeOfDayTag {
  return isTimeOfDayTag(value) ? value : autoTimeOfDayTag(fallbackAtMs);
}

/**
 * Auto time-of-day tag with the reference boundaries:
 * 05–11 Morning, 12–16 Afternoon, 17–20 Evening, else Late Night.
 */
export function autoTimeOfDayTag(timestampMs: number = Date.now()): TimeOfDayTag {
  const hour = new Date(timestampMs).getHours();
  if (hour >= 5 && hour <= 11) return 'Morning';
  if (hour >= 12 && hour <= 16) return 'Afternoon';
  if (hour >= 17 && hour <= 20) return 'Evening';
  return 'Late Night';
}

export function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const rounded = Math.trunc(value);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

/** Converts a persisted legacy V1 context tag into the Phase 2 vocabulary. */
export function timeOfDayFromLegacyContextTag(tag: string): TimeOfDayTag | null {
  if (isTimeOfDayTag(tag)) return tag;
  switch (tag.trim().toLowerCase()) {
    case 'morning':
      return 'Morning';
    case 'afternoon':
      return 'Afternoon';
    case 'evening':
      return 'Evening';
    case 'night':
    case 'late night':
      return 'Late Night';
    default:
      return null;
  }
}
