/**
 * Request spacing for exchange clients: a token bucket with priority. Exchanges count requests per
 * IP and per account; a client keeps under its exchange's limits with one gate per limit.
 */

import { sleep } from '../util';

/**
 * A token bucket with priority: up to `burst` requests go at once, then one every `intervalMs`.
 * A low-priority request (the reconciler's) leaves half the bucket for the snapshots' orders, so a reconcile
 * pass never makes an entry wait.
 */
export class RateGate {
  private tokens: number;
  private stamp: number;
  private readonly reserve: number;
  private queue: { low: boolean; go: () => void }[] = [];
  private pumping = false;
  constructor(
    readonly intervalMs: number,
    readonly burst = 1,
    private readonly now: () => number = Date.now,
    private readonly wait: (ms: number) => Promise<void> = sleep
  ) {
    this.tokens = burst;
    this.stamp = now();
    this.reserve = Math.floor(burst / 2);
  }

  pass(low = false): Promise<void> {
    return new Promise(go => {
      this.queue.push({ low, go });
      void this.pump();
    });
  }

  private refill(): void {
    const now = this.now();
    this.tokens = this.intervalMs <= 0 ? this.burst : Math.min(this.burst, this.tokens + (now - this.stamp) / this.intervalMs);
    this.stamp = now;
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length) {
        this.refill();
        const urgent = this.queue.findIndex(item => !item.low);
        const index = urgent >= 0 ? urgent : 0;
        const need = this.queue[index].low ? 1 + this.reserve : 1;
        if (this.tokens < need) {
          // In short steps, so an intent that arrives meanwhile goes first.
          await this.wait(Math.max(1, Math.min(this.intervalMs, Math.ceil((need - this.tokens) * this.intervalMs))));
          continue;
        }
        this.tokens -= 1;
        const [next] = this.queue.splice(index, 1);
        next.go();
      }
    } finally {
      this.pumping = false;
    }
  }
}
