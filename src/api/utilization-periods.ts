/**
 * Calendar helpers for the utilization report: splitting a window into report
 * periods and reading "today" in the organisation's time zone.
 *
 * Pure functions only. Dates are ISO `YYYY-MM-DD` strings throughout and are
 * evaluated as UTC calendar days, the same convention as api/capacity.ts.
 */

/** One report period, both ends inclusive. */
export interface Period {
  start: string;
  end: string;
}

export type GroupBy = 'person' | 'person_period';
export type PeriodUnit = 'week' | 'month';

function toUtc(iso: string): Date {
  return new Date(`${iso}T00:00:00Z`);
}

function toIso(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/** The day after `iso`. */
export function nextDay(iso: string): string {
  const d = toUtc(iso);
  d.setUTCDate(d.getUTCDate() + 1);
  return toIso(d);
}

/** Last day of the ISO week (Monday-Sunday) that contains `iso`. */
function endOfIsoWeek(iso: string): string {
  const d = toUtc(iso);
  const daysToSunday = (7 - d.getUTCDay()) % 7;
  d.setUTCDate(d.getUTCDate() + daysToSunday);
  return toIso(d);
}

/** Last day of the calendar month that contains `iso`. */
function endOfMonth(iso: string): string {
  const d = toUtc(iso);
  return toIso(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)));
}

/**
 * Split `[from, to]` into report periods.
 *
 * `person` grouping yields the whole window as one period. `person_period`
 * cuts it at ISO week or calendar month boundaries; the first and last period
 * are clipped to the window, so a window starting on a Wednesday gets a short
 * first week rather than days outside what was asked for.
 */
export function splitPeriods(
  from: string,
  to: string,
  groupBy: GroupBy,
  unit: PeriodUnit,
): Period[] {
  if (to < from) return [];
  if (groupBy === 'person') return [{ start: from, end: to }];

  const boundary = unit === 'week' ? endOfIsoWeek : endOfMonth;
  const periods: Period[] = [];
  let start = from;
  while (start <= to) {
    const natural = boundary(start);
    const end = natural < to ? natural : to;
    periods.push({ start, end });
    start = nextDay(end);
  }
  return periods;
}

/**
 * The calendar date in `timeZone` at instant `now`, as `YYYY-MM-DD`.
 *
 * `sv-SE` formats dates as ISO, which is why it is used here -- the locale has
 * nothing to do with the organisation. Works on Node and on Workers alike.
 */
export function dateInTimeZone(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/**
 * `now` as an ISO timestamp with the offset of `timeZone`, e.g.
 * `2026-12-10T19:00:00+01:00` -- what `meta.generated_at` reports.
 */
export function timestampInTimeZone(now: Date, timeZone: string): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const local = `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}`;
  const offsetMinutes = Math.round((toUtcFromLocal(local).getTime() - now.getTime()) / 60000);
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, '0');
  const mm = String(abs % 60).padStart(2, '0');
  return `${local}${sign}${hh}:${mm}`;
}

/**
 * Read a local wall-clock timestamp as if it were UTC. The difference to the
 * real instant is the zone offset; the sub-second part `now` carries and the
 * formatted string does not is far below the rounding to whole minutes.
 */
function toUtcFromLocal(local: string): Date {
  return new Date(`${local}Z`);
}
