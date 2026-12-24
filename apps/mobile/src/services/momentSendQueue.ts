// Phase 3.1 Moments: 3-second Undo grace window before queued P2P dispatch.
// Captures are persisted immediately with sync_state='queued'; this queue only
// delays pumpOutbound. Undo cancels the timer and deletes the local row/file.
export const MOMENT_UNDO_WINDOW_MS = 3_000;

export interface MomentSendQueueDeps {
  /** Starts P2P transfer pumping (no-op in solo demo). */
  dispatch(): void | Promise<void>;
  /** Removes the queued local media row + kisses/ file. */
  deleteMoment(id: string): Promise<unknown>;
}

export class MomentSendQueue {
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: MomentSendQueueDeps) {}

  isPending(id: string): boolean {
    return this.timers.has(id);
  }

  schedule(id: string, delayMs = MOMENT_UNDO_WINDOW_MS): void {
    this.cancel(id);
    const timer = setTimeout(() => {
      this.timers.delete(id);
      void Promise.resolve(this.deps.dispatch()).catch(() => undefined);
    }, delayMs);
    this.timers.set(id, timer);
  }

  cancel(id: string): boolean {
    const timer = this.timers.get(id);
    if (!timer) return false;
    clearTimeout(timer);
    this.timers.delete(id);
    return true;
  }

  /** Undo within the grace window: cancel pending send and delete row/file. */
  async undo(id: string): Promise<boolean> {
    const wasPending = this.cancel(id);
    if (!wasPending) return false;
    await this.deps.deleteMoment(id);
    return true;
  }

  dispose(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
