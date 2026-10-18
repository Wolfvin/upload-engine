// @WHAT: Decides how many connections to run at once, from measured throughput only
// @PART:  client
// @ENTRY: AdaptiveController
//
// @BEHAVIOR: Pure (no timers, no I/O): feed it the total bytes/sec of each window, it returns the connection limit.
//            One connection often cannot fill a link (latency, loss, per-connection shaping); past the point where the
//            link is full, more connections only add loss and cost. So it behaves like a small hill climber:
//              1. slow start — double the limit while every step raises the rate by at least `minGain`;
//              2. hold for `holdTicks` windows;
//              3. then probe alternately down (is the last connection needed? keep the smaller number if the rate
//                 stays within `tolerance`) and up (+1, keep it only if the rate rose by `minGain`);
//            while holding, a clear drop (`dropBelow` of the baseline) backs off one connection immediately.

export interface AdaptiveOptions {
  min?: number;
  max?: number;
  start?: number;
  /** Relative rate improvement required to keep added connections. */
  minGain?: number;
  /** Relative rate loss accepted when trimming one connection. */
  tolerance?: number;
  /** While holding: rate below this fraction of the baseline backs off one connection. */
  dropBelow?: number;
  holdTicks?: number;
}

type State = 'slow' | 'up' | 'down' | 'hold';

export class AdaptiveController {
  limit: number;
  private readonly min: number;
  private readonly max: number;
  private readonly minGain: number;
  private readonly tolerance: number;
  private readonly dropBelow: number;
  private readonly holdTicks: number;
  private baseline: number | null = null;
  private state: State = 'slow';
  private holdLeft = 0;
  private lastGood: number;
  private nextProbe: 'down' | 'up' = 'down';

  constructor(o: AdaptiveOptions = {}) {
    this.min = o.min ?? 1;
    this.max = o.max ?? 8;
    this.limit = Math.min(this.max, Math.max(this.min, o.start ?? 2));
    this.lastGood = this.limit;
    this.minGain = o.minGain ?? 0.08;
    this.tolerance = o.tolerance ?? 0.04;
    this.dropBelow = o.dropBelow ?? 0.8;
    this.holdTicks = o.holdTicks ?? 4;
  }

  /** Feed the total bytes/sec of the last window; returns the connection limit to use next. */
  observe(rate: number): number {
    if (this.baseline === null) {
      this.baseline = rate; // the first window ran at the starting limit
      return this.step('slow');
    }
    const base = this.baseline;
    switch (this.state) {
      case 'slow':
        if (rate >= base * (1 + this.minGain) && this.limit < this.max) {
          this.lastGood = this.limit;
          this.baseline = rate;
          return this.step('slow');
        }
        if (rate >= base * (1 + this.minGain)) {
          this.lastGood = this.limit;
          return this.hold(rate); // reached the cap while still improving
        }
        this.limit = this.lastGood; // the last doubling did not pay off
        return this.hold(Math.max(rate, base));
      case 'up':
        if (rate >= base * (1 + this.minGain)) {
          this.lastGood = this.limit;
          this.nextProbe = 'down';
          return this.hold(rate);
        }
        this.limit = this.lastGood;
        this.nextProbe = 'down';
        return this.hold(Math.max(rate, base));
      case 'down':
        if (rate >= base * (1 - this.tolerance)) {
          this.lastGood = this.limit; // the smaller number does the same job
          this.nextProbe = 'down';
          return this.hold(Math.max(rate, base * 0.97));
        }
        this.limit = this.lastGood;
        this.nextProbe = 'up';
        return this.hold(base);
      case 'hold':
        if (rate < base * this.dropBelow && this.limit > this.min) {
          this.limit--;
          this.lastGood = this.limit;
          this.baseline = rate;
          return this.limit;
        }
        this.baseline = Math.max(base * 0.9, rate); // slowly forget an old peak
        if (--this.holdLeft > 0) return this.limit;
        return this.step(this.nextProbe === 'down' && this.limit > this.min ? 'down' : 'up');
    }
  }

  /** Start a probe from the current baseline. */
  private step(kind: 'slow' | 'up' | 'down'): number {
    this.state = kind;
    if (kind === 'slow') this.limit = Math.min(this.max, this.limit * 2);
    else if (kind === 'up') this.limit = Math.min(this.max, this.limit + 1);
    else this.limit = Math.max(this.min, this.limit - 1);
    if (this.limit === this.lastGood && kind !== 'down') {
      // Already at the cap: nothing to probe upward.
      return this.hold(this.baseline ?? 0);
    }
    return this.limit;
  }

  private hold(baseline: number): number {
    this.baseline = baseline;
    this.state = 'hold';
    this.holdLeft = this.holdTicks;
    return this.limit;
  }
}
