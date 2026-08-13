import type { TimerKind } from "../../domain/src/index.js";

export interface ScheduledTimer {
  timer: TimerKind;
  runAt: number;
  dedupeKey: string;
}

export class VirtualClock {
  private readonly jobs = new Map<string, ScheduledTimer>();

  constructor(public now = 0) {}

  schedule(job: ScheduledTimer): void {
    if (!this.jobs.has(job.dedupeKey)) {
      this.jobs.set(job.dedupeKey, job);
    }
  }

  cancelAll(): void {
    this.jobs.clear();
  }

  pending(): ScheduledTimer[] {
    return [...this.jobs.values()].sort(
      (left, right) => left.runAt - right.runAt || left.dedupeKey.localeCompare(right.dedupeKey),
    );
  }

  popNextDue(target: number): ScheduledTimer | null {
    const next = this.pending().find((job) => job.runAt <= target);
    if (next === undefined) {
      this.now = target;
      return null;
    }
    this.jobs.delete(next.dedupeKey);
    this.now = next.runAt;
    return next;
  }
}
