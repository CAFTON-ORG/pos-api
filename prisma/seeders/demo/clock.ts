/**
 * Time and chance for the demo seed. Both are made repeatable: the same seed
 * gives the same store, with dates counted back from today.
 *
 * The services stamp what they write with `new Date()` (and Prisma fills
 * `@default(now())` and `@updatedAt` the same way), so the seed moves the
 * clock instead of rewriting dates afterwards: while it runs, `new Date()` and
 * `Date.now()` return the moment being played, and history is written as if it
 * happened then, in order.
 */
import { AsyncLocalStorage } from "node:async_hooks";

const RealDate = Date;
/** Milliseconds from the real clock to the played one. */
let offset = 0;
/**
 * A played moment of its own, for work running alongside other work (a few
 * sales at once): inside `runAt`, `new Date()` is that moment, whatever the
 * shared clock says.
 */
const own = new AsyncLocalStorage<{ offset: number }>();
const currentOffset = () => own.getStore()?.offset ?? offset;

class PlayedDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(RealDate.now() + currentOffset());
    else super(...(args as [number]));
  }

  static override now() {
    return RealDate.now() + currentOffset();
  }
}

/** Starts playing time: from here on `new Date()` is whatever `setNow` last said. */
export function startClock() {
  globalThis.Date = PlayedDate as DateConstructor;
}

/** Back to the real clock. */
export function stopClock() {
  offset = 0;
  globalThis.Date = RealDate;
}

/** Moves the played clock to `moment` (inside `runAt`, that work's own clock). Time then runs on from there as usual. */
export function setNow(moment: Date) {
  const store = own.getStore();
  if (store) store.offset = moment.getTime() - RealDate.now();
  else offset = moment.getTime() - RealDate.now();
}

/** Runs `work` with a clock of its own, starting at `moment`. */
export function runAt<T>(moment: Date, work: () => Promise<T>) {
  return own.run({ offset: moment.getTime() - RealDate.now() }, work);
}

/** The real time, whatever is being played. */
export const realNow = () => new RealDate(RealDate.now());

/** The store is in Manila: UTC+8 all year, no daylight saving. */
const MANILA_MS = 8 * 3_600_000;
const DAY_MS = 86_400_000;

/** Midnight in Manila, `daysAgo` days before today (real), as a UTC instant. */
export function manilaMidnight(daysAgo: number) {
  const local = RealDate.now() + MANILA_MS;
  const today = local - (local % DAY_MS);
  return new RealDate(today - daysAgo * DAY_MS - MANILA_MS);
}

/** `daysAgo` days before today at `minutes` past midnight, Manila time. */
export function at(daysAgo: number, minutes: number) {
  return new RealDate(manilaMidnight(daysAgo).getTime() + minutes * 60_000);
}

/**
 * The calendar date `daysAgo` days before today in Manila, as the API stores a
 * date the user picks (an invoice or due date): midnight UTC of that date.
 */
export function calendarDate(daysAgo: number) {
  return new RealDate(manilaMidnight(daysAgo).getTime() + MANILA_MS);
}

/** "07:30" → minutes past midnight. */
export const hhmm = (time: string) => {
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
};

/** Day of the week in Manila, `daysAgo` days before today: 0 Sunday … 6 Saturday. */
export const weekday = (daysAgo: number) => new RealDate(manilaMidnight(daysAgo).getTime() + MANILA_MS).getUTCDay();

/** Minutes past midnight in Manila, right now (real). */
export function minutesNow() {
  const local = RealDate.now() + MANILA_MS;
  return Math.floor((local % DAY_MS) / 60_000);
}

/**
 * A seeded random source (mulberry32): the same seed gives the same numbers.
 * Everything random in the demo comes from one of these.
 */
export class Random {
  private state: number;

  constructor(seed: number) {
    this.state = seed >>> 0;
  }

  /** 0 (inclusive) to 1 (exclusive). */
  next() {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  }

  /** Whole number from `min` to `max`, both included. */
  int(min: number, max: number) {
    return min + Math.floor(this.next() * (max - min + 1));
  }

  /** True with probability `p`. */
  chance(p: number) {
    return this.next() < p;
  }

  pick<T>(items: readonly T[]): T {
    return items[Math.floor(this.next() * items.length)];
  }

  /** One of `items`, more likely the heavier its weight. */
  weighted<T>(items: readonly T[], weight: (item: T) => number): T {
    const total = items.reduce((sum, item) => sum + weight(item), 0);
    let roll = this.next() * total;
    for (const item of items) {
      roll -= weight(item);
      if (roll < 0) return item;
    }
    return items[items.length - 1];
  }

  /** A string of `length` digits, e.g. a GCash reference. */
  digits(length: number) {
    let out = "";
    for (let i = 0; i < length; i++) out += this.int(0, 9);
    return out;
  }
}
