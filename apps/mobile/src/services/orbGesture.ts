// Orb Home gesture + lifecycle helpers. Pure and sensor-free so the drag
// thresholds, cancel zone, short-Kiss discard and background cleanup are
// unit-testable without rendering React Native.
import { MIN_DURATION_MS } from '../types/models';

/** Pull down or up this far from center to arm an action. */
export const ORB_ACTIVATION_PX = 64;
/** While recording, dragging back inside this radius cancels on release. */
export const ORB_CANCEL_ZONE_PX = 24;
/** First-time tap hint pill duration. */
export const ORB_HINT_MS = 2_500;
/** Kiss-sent Undo grace window. */
export const ORB_UNDO_MS = 3_000;
export const ORB_TAP_SLOP_PX = 8;
export const ORB_TAP_MAX_MS = 350;

export type OrbDirection = 'none' | 'kiss' | 'moment';
export type OrbPhase = 'idle' | 'dragging' | 'recording' | 'moment';
export type OrbKissOutcome = 'cancelled' | 'discard-short' | 'keep';

export type OrbTransition =
  | { type: 'none' }
  | { type: 'startKiss' }
  | { type: 'cancelKiss' }
  | { type: 'openMoment' }
  | { type: 'releaseKiss'; cancelled: boolean }
  | { type: 'tap' }
  | { type: 'springBack' };

/** Positive Y is downward: >= +64 records a Kiss, <= -64 opens a Moment. */
export function classifyOrbDrag(dy: number): OrbDirection {
  if (!Number.isFinite(dy)) return 'none';
  if (dy >= ORB_ACTIVATION_PX) return 'kiss';
  if (dy <= -ORB_ACTIVATION_PX) return 'moment';
  return 'none';
}

/** Returning near the center while pulling down cancels the recording. */
export function isOrbCancelZone(dy: number): boolean {
  return Number.isFinite(dy) && Math.abs(dy) < ORB_CANCEL_ZONE_PX;
}

export function shouldDiscardShortKiss(durationMs: number): boolean {
  return !Number.isFinite(durationMs) || durationMs < MIN_DURATION_MS;
}

export function resolveOrbKissOutcome(
  durationMs: number,
  cancelled: boolean
): OrbKissOutcome {
  if (cancelled) return 'cancelled';
  if (shouldDiscardShortKiss(durationMs)) return 'discard-short';
  return 'keep';
}

export function isQuickOrbTap(dx: number, dy: number, durationMs: number): boolean {
  return (
    Number.isFinite(durationMs) &&
    durationMs >= 0 &&
    durationMs <= ORB_TAP_MAX_MS &&
    Math.abs(dx) < ORB_TAP_SLOP_PX &&
    Math.abs(dy) < ORB_TAP_SLOP_PX
  );
}

export interface OrbGestureSnapshot {
  phase: OrbPhase;
  cancelRequested: boolean;
  isRecordingPhase: boolean;
}

/**
 * Small state machine driven by PanResponder callbacks. It emits one-shot
 * transitions (`startKiss` / `openMoment` / `cancelKiss`) so OrbHome never
 * launches duplicate actions while the finger keeps moving.
 */
export class OrbGestureController {
  private phase: OrbPhase = 'idle';
  private cancelRequested = false;
  private grantAt = 0;
  private lastDx = 0;
  private lastDy = 0;

  get snapshot(): OrbGestureSnapshot {
    return {
      phase: this.phase,
      cancelRequested: this.cancelRequested,
      isRecordingPhase: this.phase === 'recording',
    };
  }

  onGrant(now: number): OrbTransition {
    if (this.phase !== 'idle') return { type: 'none' };
    this.phase = 'dragging';
    this.cancelRequested = false;
    this.grantAt = now;
    this.lastDx = 0;
    this.lastDy = 0;
    return { type: 'none' };
  }

  onMove(dx: number, dy: number): OrbTransition {
    this.lastDx = Number.isFinite(dx) ? dx : 0;
    this.lastDy = Number.isFinite(dy) ? dy : 0;
    if (this.phase === 'dragging') {
      const direction = classifyOrbDrag(dy);
      if (direction === 'kiss') {
        this.phase = 'recording';
        this.cancelRequested = false;
        return { type: 'startKiss' };
      }
      if (direction === 'moment') {
        this.phase = 'moment';
        this.cancelRequested = false;
        return { type: 'openMoment' };
      }
      return { type: 'none' };
    }
    if (this.phase === 'recording') {
      if (!this.cancelRequested && isOrbCancelZone(dy)) {
        this.cancelRequested = true;
        return { type: 'cancelKiss' };
      }
      return { type: 'none' };
    }
    return { type: 'none' };
  }

  onRelease(now: number): OrbTransition {
    const previous = this.phase;
    const cancelled = this.cancelRequested;
    this.phase = 'idle';
    this.cancelRequested = false;
    if (previous === 'dragging') {
      return isQuickOrbTap(this.lastDx, this.lastDy, now - this.grantAt)
        ? { type: 'tap' }
        : { type: 'springBack' };
    }
    if (previous === 'recording') {
      // Also cancel if a fast final drag ended inside the center cancel zone
      // without an intermediate move event.
      return {
        type: 'releaseKiss',
        cancelled: cancelled || isOrbCancelZone(this.lastDy),
      };
    }
    return { type: 'springBack' };
  }

  onTerminate(): OrbTransition {
    const previous = this.phase;
    this.phase = 'idle';
    this.cancelRequested = false;
    if (previous === 'recording') {
      return { type: 'releaseKiss', cancelled: true };
    }
    return { type: 'springBack' };
  }

  /** Reset transient gesture state (used when backgrounding or switching UI). */
  reset(): void {
    this.phase = 'idle';
    this.cancelRequested = false;
    this.grantAt = 0;
    this.lastDx = 0;
    this.lastDy = 0;
  }
}

/**
 * AppState backgrounding helper: always reset the gesture/orb state, and stop
 * + discard any in-flight recording safely. Async/native cleanup failures are
 * swallowed so backgrounding can never crash the app.
 */
export function abortOrbOnBackground(input: {
  isRecording: boolean;
  stopAndDiscard: () => void | Promise<void>;
  resetGesture: () => void;
}): boolean {
  try {
    input.resetGesture();
  } catch {
    // State reset is best-effort.
  }
  if (!input.isRecording) return false;
  try {
    const result = input.stopAndDiscard();
    if (result && typeof (result as Promise<void>).catch === 'function') {
      void (result as Promise<void>).catch(() => undefined);
    }
  } catch {
    // Native recorder cleanup must never throw out of an AppState listener.
  }
  return true;
}
