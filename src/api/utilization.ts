/**
 * Utilization KPIs per person and period -- the domain layer of
 * `get_utilization`.
 *
 * Pure functions only: no API calls, no clock. Everything the arithmetic needs
 * is passed in, so every rule below is unit-testable without mocks and the
 * same input always produces the same output.
 *
 * The definitions are the KPI doc of the operations hub (chapter 2.1-2.7, 5.1),
 * with the deviations listed in docs/utilization-spec.md. This file is the
 * binding implementation; DEFINITION_VERSION names which revision it is.
 */
import type { ProductiveBooking, ProductiveTimeEntry } from './types.js';
import { classifyBooking } from './bookings-client.js';
import {
  bookedMinutes,
  contractedMinutes,
  sliceForDate,
  type AvailabilitySlice,
} from './capacity.js';
import { nextDay, type Period } from './utilization-periods.js';

/** Version of the output shape. A breaking change bumps the major. */
export const SCHEMA_VERSION = '1.0';

/** Revision of the KPI definitions this code implements. */
export const DEFINITION_VERSION = '0.2';

/** Below this, `completeness` of a finished period sets `incomplete_timesheet`. */
export const COMPLETENESS_THRESHOLD = 0.95;

/** A working pattern below this share of a full-time week is implausible. */
export const IMPLAUSIBLE_PATTERN_SHARE = 0.1;

/** Full-time reference for the plausibility check: 8 h per weekday. */
export const FULL_TIME_MINUTES_PER_WEEKDAY = 480;

export type DataQualityFlag =
  | 'no_working_pattern'
  | 'implausible_working_pattern'
  | 'pending_absences'
  | 'absence_booked_as_time'
  | 'incomplete_timesheet'
  | 'entry_or_exit_in_period';

/** What the report needs to know about a person, already read off the API. */
export interface PersonFacts {
  id: string;
  name: string;
  role: string | null;
  company: string | null;
  /** The working pattern, already cut off at the exit date (see effectiveSlices). */
  slices: AvailabilitySlice[];
}

/** Organisation-specific classification, from the deployment's configuration. */
export interface UtilizationSettings {
  /** Absence types (events) that stand for public holidays. */
  holidayEventIds: ReadonlySet<string>;
  /** Services that absence time is still booked on, as time entries. */
  absenceServiceIds: ReadonlySet<string>;
  /** Absence types that mean remote work -- never deducted from capacity. */
  remoteEventIds: ReadonlySet<string>;
  /** The current date in the organisation's time zone. */
  today: string;
  includeForecast: boolean;
}

/** Everything one person brings into one period. */
export interface PersonActivity {
  bookings: ProductiveBooking[];
  entries: ProductiveTimeEntry[];
}

export interface UtilizationRow {
  person_id: string;
  person_name: string;
  role: string | null;
  company: string | null;
  period_start: string;
  period_end: string;
  capacity_gross_h: number | null;
  holidays_h: number;
  absence_h: number;
  capacity_net_h: number | null;
  booked_h: number;
  billable_h: number;
  nonbillable_h: number;
  utilization_total: number | null;
  utilization_billable: number | null;
  completeness: number | null;
  forecast_booked_h: number | null;
  forecast_utilization: number | null;
  data_quality_flags: DataQualityFlag[];
}

/** Minutes to decimal hours, cut to 4 places so float noise stays out. */
export function toHours(minutes: number): number {
  return Math.round((minutes / 60) * 10000) / 10000;
}

/** `part / whole`, unrounded, or null when the whole is unknown or zero. */
export function ratio(part: number, whole: number | null): number | null {
  if (whole === null || whole <= 0) return null;
  return part / whole;
}

/**
 * The working pattern as it applies to a person who may have left.
 *
 * A deactivated person often keeps an open-ended slice, which would keep
 * charging capacity after the exit. Every slice is therefore cut at the
 * deactivation date, and slices starting after it are dropped.
 */
export function effectiveSlices(
  slices: AvailabilitySlice[],
  deactivatedOn: string | null,
): AvailabilitySlice[] {
  if (!deactivatedOn) return slices;
  return slices
    .filter((s) => s.from <= deactivatedOn)
    .map((s) => (s.to === null || s.to > deactivatedOn ? { ...s, to: deactivatedOn } : s));
}

interface AbsenceTotals {
  holidayMinutes: number;
  absenceMinutes: number;
  pending: boolean;
}

/** True when a booking is withdrawn and frees its period again. */
function isWithdrawn(booking: ProductiveBooking): boolean {
  return booking.attributes.canceled === true || booking.attributes.rejected === true;
}

/**
 * Approved time off in the period, split into public holidays and the rest.
 *
 * Remote work is presence and is skipped. Absences still waiting for a
 * decision are not counted -- they may yet be rejected -- but they set the
 * `pending` marker so the report says that the figure may still move.
 */
export function absencesInPeriod(
  bookings: ProductiveBooking[],
  slices: AvailabilitySlice[],
  period: Period,
  settings: UtilizationSettings,
): AbsenceTotals {
  const totals: AbsenceTotals = { holidayMinutes: 0, absenceMinutes: 0, pending: false };
  for (const booking of bookings) {
    if (classifyBooking(booking, settings.remoteEventIds) !== 'time_off') continue;
    if (isWithdrawn(booking)) continue;

    const minutes = bookedMinutes(booking, slices, period.start, period.end);
    if (minutes === 0) continue;
    if (booking.attributes.approved !== true) {
      totals.pending = true;
      continue;
    }

    const eventId = booking.relationships?.event?.data?.id;
    if (eventId && settings.holidayEventIds.has(eventId)) totals.holidayMinutes += minutes;
    else totals.absenceMinutes += minutes;
  }
  return totals;
}

interface TimeTotals {
  bookedMinutes: number;
  billableMinutes: number;
  /** Time on absence services, moved over to absence. */
  absenceMinutes: number;
  /** Booked minutes on days before `today`, for the forecast. */
  bookedBeforeTodayMinutes: number;
}

/**
 * Tracked and billable time in the period.
 *
 * Billable time is the entry's own `billable_time`: Productive derives it from
 * the service's billing type and the budget, and its time reports sum the same
 * field, so this is what reconciles with them. Time on a configured absence
 * service is not work and moves over to absence (transition rule).
 */
export function timeInPeriod(
  entries: ProductiveTimeEntry[],
  period: Period,
  settings: UtilizationSettings,
): TimeTotals {
  const totals: TimeTotals = {
    bookedMinutes: 0,
    billableMinutes: 0,
    absenceMinutes: 0,
    bookedBeforeTodayMinutes: 0,
  };
  for (const entry of entries) {
    const { date, time } = entry.attributes;
    if (date < period.start || date > period.end) continue;
    const minutes = typeof time === 'number' ? time : 0;

    const serviceId = entry.relationships?.service?.data?.id;
    if (serviceId && settings.absenceServiceIds.has(serviceId)) {
      totals.absenceMinutes += minutes;
      continue;
    }
    totals.bookedMinutes += minutes;
    const billable = entry.attributes.billable_time;
    totals.billableMinutes += typeof billable === 'number' ? billable : 0;
    if (date < settings.today) totals.bookedBeforeTodayMinutes += minutes;
  }
  return totals;
}

/**
 * Planned project time from today to the end of the period.
 *
 * Only project bookings count (absences are already in the net capacity), and
 * only firm ones: cancelled, rejected and tentative (draft) bookings are left
 * out. Returns null when the whole period lies in the past.
 */
export function plannedFromToday(
  bookings: ProductiveBooking[],
  slices: AvailabilitySlice[],
  period: Period,
  today: string,
): number | null {
  if (period.end < today) return null;
  const from = period.start > today ? period.start : today;
  let minutes = 0;
  for (const booking of bookings) {
    if (classifyBooking(booking) !== 'project') continue;
    if (isWithdrawn(booking) || booking.attributes.draft === true) continue;
    minutes += bookedMinutes(booking, slices, from, period.end);
  }
  return minutes;
}

/** Weekdays in the period on which some slice of the pattern applies. */
function coveredWeekdays(slices: AvailabilitySlice[], period: Period): number {
  let days = 0;
  for (let day = period.start; day <= period.end; day = nextDay(day)) {
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    if (sliceForDate(slices, day)) days += 1;
  }
  return days;
}

/**
 * True when the pattern starts or ends inside the period -- an entry or exit,
 * which makes the capacity of this period a pro-rated one.
 */
export function entryOrExitInPeriod(slices: AvailabilitySlice[], period: Period): boolean {
  if (slices.length === 0) return false;
  const first = slices.reduce((min, s) => (s.from < min ? s.from : min), slices[0].from);
  const ends = slices.map((s) => s.to);
  const last = ends.includes(null)
    ? null
    : (ends as string[]).reduce((max, to) => (to > max ? to : max));
  const entersInside = first > period.start && first <= period.end;
  const leavesInside = last !== null && last < period.end && last >= period.start;
  return entersInside || leavesInside;
}

function isImplausible(grossMinutes: number, slices: AvailabilitySlice[], period: Period): boolean {
  const reference = coveredWeekdays(slices, period) * FULL_TIME_MINUTES_PER_WEEKDAY;
  return reference > 0 && grossMinutes < reference * IMPLAUSIBLE_PATTERN_SHARE;
}

interface FlagInputs {
  slices: AvailabilitySlice[];
  period: Period;
  gross: number | null;
  completeness: number | null;
  pendingAbsences: boolean;
  absenceAsTime: boolean;
  today: string;
}

/** The data-quality flags of one row, in a fixed order. */
export function flagsFor(input: FlagInputs): DataQualityFlag[] {
  const flags: DataQualityFlag[] = [];
  if (input.gross === null) flags.push('no_working_pattern');
  else if (isImplausible(input.gross, input.slices, input.period)) {
    flags.push('implausible_working_pattern');
  }
  if (input.pendingAbsences) flags.push('pending_absences');
  if (input.absenceAsTime) flags.push('absence_booked_as_time');
  // Only a finished period can be judged: half way through a month every
  // timesheet is "incomplete", and the flag would mean nothing.
  const finished = input.period.end < input.today;
  if (finished && input.completeness !== null && input.completeness < COMPLETENESS_THRESHOLD) {
    flags.push('incomplete_timesheet');
  }
  if (entryOrExitInPeriod(input.slices, input.period)) flags.push('entry_or_exit_in_period');
  return flags;
}

interface Forecast {
  forecast_booked_h: number | null;
  forecast_utilization: number | null;
}

/**
 * Booked time so far plus firm project bookings from today on, against the net
 * capacity: where the period will land if the plan holds. For a period wholly
 * in the past it equals the actual figures.
 */
function forecastFor(
  activity: PersonActivity,
  person: PersonFacts,
  period: Period,
  time: TimeTotals,
  netMinutes: number | null,
  settings: UtilizationSettings,
): Forecast {
  if (!settings.includeForecast) return { forecast_booked_h: null, forecast_utilization: null };
  const planned = plannedFromToday(activity.bookings, person.slices, period, settings.today);
  const minutes = planned === null ? time.bookedMinutes : time.bookedBeforeTodayMinutes + planned;
  return { forecast_booked_h: toHours(minutes), forecast_utilization: ratio(minutes, netMinutes) };
}

/**
 * One report row: the KPIs of one person in one period.
 *
 * capacity_net = gross - holidays - absence, where both deductions are booked
 * absences: a public holiday reduces capacity only when it is booked as one,
 * not by the calendar alone. completeness counts holidays as covered time,
 * otherwise every December would read as an incomplete timesheet.
 */
export function computeRow(
  person: PersonFacts,
  period: Period,
  activity: PersonActivity,
  settings: UtilizationSettings,
): UtilizationRow {
  const gross = contractedMinutes(person.slices, period.start, period.end);
  const absences = absencesInPeriod(activity.bookings, person.slices, period, settings);
  const time = timeInPeriod(activity.entries, period, settings);

  const absenceMinutes = absences.absenceMinutes + time.absenceMinutes;
  const net = gross === null ? null : gross - absences.holidayMinutes - absenceMinutes;
  const covered = time.bookedMinutes + absences.holidayMinutes + absenceMinutes;
  const completeness = ratio(covered, gross);

  return {
    person_id: person.id,
    person_name: person.name,
    role: person.role,
    company: person.company,
    period_start: period.start,
    period_end: period.end,
    capacity_gross_h: gross === null ? null : toHours(gross),
    holidays_h: toHours(absences.holidayMinutes),
    absence_h: toHours(absenceMinutes),
    capacity_net_h: net === null ? null : toHours(net),
    booked_h: toHours(time.bookedMinutes),
    billable_h: toHours(time.billableMinutes),
    nonbillable_h: toHours(time.bookedMinutes - time.billableMinutes),
    utilization_total: ratio(time.bookedMinutes, net),
    utilization_billable: ratio(time.billableMinutes, net),
    completeness,
    ...forecastFor(activity, person, period, time, net, settings),
    data_quality_flags: flagsFor({
      slices: person.slices,
      period,
      gross,
      completeness,
      pendingAbsences: absences.pending,
      absenceAsTime: time.absenceMinutes > 0,
      today: settings.today,
    }),
  };
}
