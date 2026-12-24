// Foreground arrival-feedback batching: several new Kisses/Moments arriving in
// one burst produce a single gentle success haptic, never a buzz per item.
export const ARRIVAL_HAPTIC_BATCH_MS = 300;

export interface ArrivalHapticBatcherDeps {
  isForeground: () => boolean;
  notify: () => void;
  windowMs?: number;
}

export class ArrivalHapticBatcher {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly windowMs: number;

  constructor(private readonly deps: ArrivalHapticBatcherDeps) {
    this.windowMs = deps.windowMs ?? ARRIVAL_HAPTIC_BATCH_MS;
  }

  notifyArrival(): void {
    if (!this.deps.isForeground()) return;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.deps.isForeground()) this.deps.notify();
    }, this.windowMs);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
