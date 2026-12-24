// Warm, human-friendly timestamp formatting for Kisses and Moments.
// Examples: "Just now", "Today, 11:42 PM", "Yesterday", "Dec 22".

function startOfLocalDay(date: Date): number {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

export function formatFriendlyTimestamp(timestampMs: number, nowMs: number = Date.now()): string {
  if (!Number.isFinite(timestampMs)) return '';
  const timestamp = new Date(timestampMs);
  if (Number.isNaN(timestamp.getTime())) return '';
  const now = new Date(nowMs);
  const elapsed = nowMs - timestampMs;
  if (elapsed >= 0 && elapsed < 60_000) return 'Just now';

  const dayDiff = Math.round(
    (startOfLocalDay(now) - startOfLocalDay(timestamp)) / (24 * 60 * 60 * 1000)
  );
  const time = timestamp.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (dayDiff === 0) return `Today, ${time}`;
  if (dayDiff === 1) return 'Yesterday';
  if (timestamp.getFullYear() === now.getFullYear()) {
    return timestamp.toLocaleDateString([], { month: 'short', day: 'numeric' });
  }
  return timestamp.toLocaleDateString([], {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
}

export const formatWhen = formatFriendlyTimestamp;
export const formatTimestamp = formatFriendlyTimestamp;
