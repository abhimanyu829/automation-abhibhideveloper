/**
 * Counts events in a trailing window using constant memory.
 *
 * Only the most recent `threshold` timestamps are kept. The threshold is reached exactly when
 * the oldest of those is still inside the window. Per process: replicas count separately.
 */
export class ThresholdWindow {
  private readonly stamps: number[] = [];

  constructor(
    private readonly threshold: number,
    private readonly windowMs: number,
  ) {}

  /** Records one event at `nowMs`. Returns true when `threshold` events fall within the window. */
  record(nowMs: number): boolean {
    this.stamps.push(nowMs);
    if (this.stamps.length > this.threshold) {
      this.stamps.shift();
    }
    const oldest = this.stamps[0];
    return (
      this.stamps.length >= this.threshold && oldest !== undefined && nowMs - oldest < this.windowMs
    );
  }
}
