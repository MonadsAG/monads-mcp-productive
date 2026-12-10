/**
 * How much an absence books: the booking method and the quantity attributes
 * that go with it, derived from the request and the person's contract.
 *
 * Kept apart from absences.ts so the sizing rules can be tested without mocks
 * and create_absence stays readable.
 */
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { ProductiveEvent } from '../api/types.js';
import {
  BOOKING_METHOD,
  buildQuantity,
  countWorkingDays,
  defaultBookingMethod,
  type BookingMethodId,
  type BookingQuantity,
} from '../api/bookings-client.js';
import {
  contractedMinutes,
  percentageMinutes,
  workingDaysInRange,
  type AvailabilitySlice,
} from '../api/capacity.js';

export interface AbsenceAmountRequest {
  hours_per_day?: number;
  percentage?: number;
  booking_method_id?: number;
}

export interface AbsenceAmount {
  method: BookingMethodId;
  quantity: BookingQuantity;
  workingDays: number;
  /** Set for methods 1 and 3. */
  hoursPerDay?: number;
  /** Set for method 2. */
  percentage?: number;
  /**
   * What the booking comes to, in minutes. For method 2 this is an estimate:
   * Productive computes the real `total_time` itself. Null when the person has
   * no pattern on file to estimate from.
   */
  estimatedMinutes: number | null;
}

/**
 * Working days in the range and hours on each of them.
 *
 * Both halves have to come from the same source. Taking the hours from the
 * person's pattern but the days from the calendar charges a Mon-Thu contract for
 * the Friday too -- a plain week of leave becomes 40h against 32h contracted and
 * comes back out of get_capacity_overview flagged OVERBOOKED.
 */
export function sizeAbsence(
  slices: AvailabilitySlice[],
  fromIso: string,
  toIso: string,
): { workingDays: number; hoursPerDay: number | null } {
  const workingDays = workingDaysInRange(slices, fromIso, toIso);
  const contracted = contractedMinutes(slices, fromIso, toIso);

  // Dividing back out keeps hoursPerDay * workingDays exactly equal to the
  // contracted minutes, even across a week with uneven days.
  const hoursPerDay =
    contracted !== null && contracted > 0 && workingDays > 0 ? contracted / workingDays / 60 : null;

  return { workingDays, hoursPerDay };
}

function invalid(message: string): McpError {
  return new McpError(ErrorCode.InvalidParams, message);
}

/** Pick the method, refusing combinations that contradict each other. */
function chooseMethod(request: AbsenceAmountRequest, event: ProductiveEvent): BookingMethodId {
  if (request.percentage !== undefined && request.hours_per_day !== undefined) {
    throw invalid('percentage and hours_per_day are mutually exclusive -- pass one of them.');
  }
  if (request.percentage !== undefined) {
    const explicit = request.booking_method_id;
    if (explicit !== undefined && explicit !== BOOKING_METHOD.PERCENTAGE) {
      throw invalid(
        `percentage books with booking_method_id 2; booking_method_id ${explicit} contradicts it. Drop one of the two.`,
      );
    }
    return BOOKING_METHOD.PERCENTAGE;
  }
  if (request.booking_method_id === BOOKING_METHOD.PERCENTAGE) {
    throw invalid('booking_method_id 2 (percentage) requires a percentage value (1-100).');
  }
  return (request.booking_method_id ?? defaultBookingMethod(event)) as BookingMethodId;
}

function noWorkingDays(from: string, to: string): McpError {
  return invalid(`${from} to ${to} contains no working days (weekends only).`);
}

function percentageAmount(
  percentage: number,
  slices: AvailabilitySlice[],
  from: string,
  to: string,
): AbsenceAmount {
  const workingDays =
    slices.length > 0 ? workingDaysInRange(slices, from, to) : countWorkingDays(from, to);
  if (workingDays === 0) throw noWorkingDays(from, to);

  const estimatedMinutes = percentageMinutes(slices, from, to, percentage);
  if (slices.length > 0 && !estimatedMinutes) {
    throw invalid(
      `This person is not contracted to work on any day between ${from} and ${to}, so a percentage of their contract books nothing.`,
    );
  }

  return {
    method: BOOKING_METHOD.PERCENTAGE,
    quantity: buildQuantity(BOOKING_METHOD.PERCENTAGE, { percentage }),
    workingDays,
    percentage,
    estimatedMinutes,
  };
}

function hoursAmount(
  method: BookingMethodId,
  request: AbsenceAmountRequest,
  slices: AvailabilitySlice[],
  from: string,
  to: string,
): AbsenceAmount {
  // The person's own pattern sizes the absence; countWorkingDays is only the
  // fallback for somebody with no pattern on file.
  const sized = sizeAbsence(slices, from, to);
  const workingDays = slices.length > 0 ? sized.workingDays : countWorkingDays(from, to);

  if (workingDays === 0) throw noWorkingDays(from, to);
  if (slices.length > 0 && sized.hoursPerDay === null && request.hours_per_day === undefined) {
    throw invalid(
      `This person is not contracted to work on any day between ${from} and ${to}, so there is nothing to book off. Pass hours_per_day explicitly to override.`,
    );
  }

  const hoursPerDay = request.hours_per_day ?? sized.hoursPerDay ?? 8;
  let quantity: BookingQuantity;
  try {
    quantity = buildQuantity(method, { hoursPerDay, workingDays });
  } catch (error) {
    throw invalid(error instanceof Error ? error.message : 'Invalid booking amount');
  }

  return {
    method,
    quantity,
    workingDays,
    hoursPerDay,
    estimatedMinutes: Math.round(hoursPerDay * 60 * workingDays),
  };
}

/** Resolve method and quantity for an absence request. */
export function resolveAbsenceAmount(
  request: AbsenceAmountRequest,
  event: ProductiveEvent,
  slices: AvailabilitySlice[],
  from: string,
  to: string,
): AbsenceAmount {
  const method = chooseMethod(request, event);
  return method === BOOKING_METHOD.PERCENTAGE && request.percentage !== undefined
    ? percentageAmount(request.percentage, slices, from, to)
    : hoursAmount(method, request, slices, from, to);
}
