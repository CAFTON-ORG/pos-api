import ApiError from "./api-error.util";

/**
 * The period a dashboard figure covers, in whole local days on the store's
 * clock: a preset (today, this week from Monday, this month from the 1st, each
 * up to the end of today), custom first and last days, or the dashboard's
 * older "last N days" ranges. The comparison period is the same number of
 * days immediately before, as Business Reports compare.
 */
export const PRESETS = ["today", "week", "month"] as const;
export type Preset = (typeof PRESETS)[number];

export const LEGACY_RANGES = { "1d": 1, "7d": 7, "30d": 30, "90d": 90 } as const;
export type LegacyRange = keyof typeof LEGACY_RANGES;

export const MAX_DAYS = 366;

/** What the query string asked for: at most one of these is used, in this order. */
export type PeriodQuery = { preset?: Preset; from?: string; to?: string; range?: LegacyRange };

export type DayWindow = {
  /** First and last local day, inclusive ("2026-11-01"). */
  firstDay: string;
  lastDay: string;
  days: number;
  /** The same window as instants: `from` inclusive, `to` exclusive. */
  from: Date;
  to: Date;
};

export type ResolvedWindow = DayWindow & {
  preset: Preset | null;
  previous: DayWindow;
  /** Charts over more than two months are bucketed by week. */
  groupBy: "day" | "week";
};

const DAY_MS = 86_400_000;
export const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

/** "2026-11-13": the local date of a moment. */
export function localDate(d: Date, timezone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(d);
}

/** Date-only arithmetic on "YYYY-MM-DD" keys, so no time zone or DST drift. */
const keyToUtc = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
};
const utcToKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
export const addDays = (key: string, days: number) => utcToKey(keyToUtc(key) + days * DAY_MS);
const daysBetween = (first: string, last: string) => Math.round((keyToUtc(last) - keyToUtc(first)) / DAY_MS) + 1;

/** How far ahead of UTC the zone's clock is at this moment, in ms. */
function offsetAt(ms: number, timezone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(new Date(ms));
  const get = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  const wall = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return wall - (ms - (ms % 1000));
}

/** The moment a local day starts in the zone ("2026-11-13" in Manila → 2026-11-12T16:00Z). */
export function startOfLocalDay(key: string, timezone: string) {
  const wall = keyToUtc(key);
  let ms = wall - offsetAt(wall, timezone);
  // Once more, in case the offset differs on that side of a DST change.
  ms = wall - offsetAt(ms, timezone);
  return new Date(ms);
}

function dayWindow(firstDay: string, lastDay: string, timezone: string): DayWindow {
  return {
    firstDay,
    lastDay,
    days: daysBetween(firstDay, lastDay),
    from: startOfLocalDay(firstDay, timezone),
    to: startOfLocalDay(addDays(lastDay, 1), timezone),
  };
}

const isRealDate = (key: string) => DATE_KEY.test(key) && utcToKey(keyToUtc(key)) === key;

/** The window a query asks for. Defaults to this month. Throws a 400 for impossible or over-long custom ranges. */
export function resolveWindow(q: PeriodQuery, timezone: string, now = new Date()): ResolvedWindow {
  const today = localDate(now, timezone);
  let preset: Preset | null = null;
  let first: string;
  let last = today;

  if (q.from || q.to) {
    const from = q.from ?? q.to!;
    const to = q.to ?? q.from!;
    if (!isRealDate(from) || !isRealDate(to)) throw new ApiError(400, "Dates must be real days, as YYYY-MM-DD.");
    if (from > to) throw new ApiError(400, '"from" must be on or before "to".');
    if (daysBetween(from, to) > MAX_DAYS) throw new ApiError(400, "Pick a range of a year or less.");
    first = from;
    last = to;
  } else if (q.range && !q.preset) {
    first = addDays(today, -(LEGACY_RANGES[q.range] - 1));
  } else {
    preset = q.preset ?? "month";
    if (preset === "today") first = today;
    else if (preset === "week") {
      const weekday = new Date(keyToUtc(today)).getUTCDay();
      first = addDays(today, -((weekday + 6) % 7));
    } else first = `${today.slice(0, 8)}01`;
  }

  const current = dayWindow(first, last, timezone);
  const previous = dayWindow(addDays(first, -current.days), addDays(first, -1), timezone);
  return { ...current, preset, previous, groupBy: current.days > 62 ? "week" : "day" };
}

/** Every local day from `first` to `last`, or the Monday of every week they touch. */
export function bucketStarts(w: Pick<DayWindow, "firstDay" | "lastDay">, unit: "day" | "week") {
  let cursor = w.firstDay;
  if (unit === "week") {
    const weekday = new Date(keyToUtc(cursor)).getUTCDay();
    cursor = addDays(cursor, -((weekday + 6) % 7));
  }
  const step = unit === "week" ? 7 : 1;
  const starts: string[] = [];
  for (let guard = 0; cursor <= w.lastDay && guard < 400; guard++, cursor = addDays(cursor, step)) starts.push(cursor);
  return starts;
}
