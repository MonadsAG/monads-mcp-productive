/**
 * Small helpers shared by the resource-management tools, kept in one place so
 * absence, booking and capacity tools behave identically.
 */
import { z } from 'zod';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { ProductiveAPIClient } from '../api/client.js';
import { countWorkingDays, resolveAbsenceType } from '../api/bookings-client.js';
import type { ProductiveEvent } from '../api/types.js';
import {
  parseAvailabilities,
  workingDaysInRange,
  type AvailabilitySlice,
} from '../api/capacity.js';
import { toMcpError } from '../utils/errors.js';

export type ToolResult = {
  content: Array<{ type: string; text: string }>;
  /** Machine-readable result, for tools that declare an `outputSchema`. */
  structuredContent?: Record<string, unknown>;
};

/** Some MCP clients send booleans as strings; accept both. */
export const coerceBoolean = z.preprocess(
  (v) => (v === 'true' ? true : v === 'false' ? false : v),
  z.boolean(),
);

/** Resolve the "me" shorthand against the configured user. */
export function resolvePersonId(value: string, config?: { PRODUCTIVE_USER_ID?: string }): string {
  if (value !== 'me') return value;
  if (!config?.PRODUCTIVE_USER_ID) {
    throw new McpError(
      ErrorCode.InvalidParams,
      'Cannot use "me" - PRODUCTIVE_USER_ID is not configured in this deployment. Pass an explicit person_id.',
    );
  }
  return config.PRODUCTIVE_USER_ID;
}

/**
 * Best-effort display name for a person.
 *
 * Used in confirmation previews so a mistyped ID is visible before anything is
 * written. Falls back to the bare ID rather than failing the whole call.
 */
export async function describePerson(
  client: ProductiveAPIClient,
  personId: string,
): Promise<string> {
  try {
    const person = await client.getPerson(personId);
    const first = person.data.attributes.first_name ?? '';
    const last = person.data.attributes.last_name ?? '';
    const name = `${first} ${last}`.trim();
    return name ? `${name} (ID ${personId})` : `ID ${personId}`;
  } catch {
    return `ID ${personId}`;
  }
}

/**
 * The person's contracted working pattern, or an empty pattern when unknown.
 *
 * Never fails the call: a booking is still writable for somebody whose pattern
 * cannot be read, it just falls back to a calendar week.
 */
export async function personPattern(
  client: ProductiveAPIClient,
  personId: string,
): Promise<AvailabilitySlice[]> {
  try {
    const person = await client.getPerson(personId);
    return parseAvailabilities(person.data.attributes.availabilities);
  } catch {
    return [];
  }
}

/**
 * Working days in a range as the *person* works them.
 *
 * Only relevant where hours are multiplied by days (booking_method_id 3): using
 * calendar Mon-Fri there charges a Mon-Thu contract for the Friday too, so a
 * plain week of leave is written as 40h against 32h contracted and comes back
 * out of get_capacity_overview flagged OVERBOOKED. Falls back to the calendar
 * for a person with no pattern on file.
 */
export async function personWorkingDays(
  client: ProductiveAPIClient,
  personId: string | undefined,
  from: string,
  to: string,
): Promise<number> {
  if (!personId) return countWorkingDays(from, to);
  const slices = await personPattern(client, personId);
  return slices.length > 0 ? workingDaysInRange(slices, from, to) : countWorkingDays(from, to);
}

/** Translate the API failures worth explaining; rethrow everything else as-is. */
export function translateBookingError(message: string): McpError | null {
  if (/has no allowance for this person/i.test(message)) {
    return new McpError(
      ErrorCode.InvalidParams,
      'This absence type has a limited allowance and none is set up for this person for this period. ' +
        'Grant one with create_entitlement (needs a token allowed to manage time off), or pick an absence type that is not capped.',
    );
  }

  if (/unavailable for booking during selected period/i.test(message)) {
    return new McpError(
      ErrorCode.InvalidParams,
      'That service cannot take this person for the selected period. Its budget usually has to run over the whole booking period and the person has to be a member of it. ' +
        'Pick a service whose budget covers these dates, or shorten the period.',
    );
  }

  if (/data\/attributes\/person/i.test(message)) {
    return new McpError(
      ErrorCode.InvalidParams,
      'Productive rejected the person for this booking. The person may be deactivated, or the ID may not exist.',
    );
  }

  return translateEntitlementError(message);
}

/** The entitlement 422s, turned into something a caller can act on. */
function translateEntitlementError(message: string): McpError | null {
  if (/must be >= used/i.test(message)) {
    return new McpError(
      ErrorCode.InvalidParams,
      'Productive refused: the allowance cannot go below what this person has already taken or requested. Check list_entitlements for the used amount.',
    );
  }
  if (/full or half-day only/i.test(message)) {
    return new McpError(
      ErrorCode.InvalidParams,
      'Productive refused: allowances in days take whole or half days only (e.g. 25 or 25.5).',
    );
  }
  if (/bookings exist on this allowance (after the end|before the start) date/i.test(message)) {
    return new McpError(
      ErrorCode.InvalidParams,
      'Productive refused the new period: absences already booked against this allowance would fall outside it. Move or cancel those absences first, or keep the period.',
    );
  }
  if (/number too big/i.test(message)) {
    return new McpError(
      ErrorCode.InvalidParams,
      'Productive refused: the allowance is larger than the period allows. Lengthen the period or lower the allowance.',
    );
  }
  return null;
}

/**
 * Normalise anything thrown inside a tool into an McpError.
 *
 * Only the booking-specific translation lives here; everything else is handed
 * to `toMcpError`, which is what every other tool in this repo uses. Rolling
 * the mapping by hand loses what that function knows: a 404/422 from the API is
 * the caller's fault (InvalidParams), and a 429 needs the rate-limit numbers
 * spelled out. Both came back as a bare InternalError before.
 */
export function rethrowToolError(error: unknown): never {
  if (error instanceof Error && !(error instanceof McpError)) {
    const translated = translateBookingError(error.message);
    if (translated) throw translated;
  }

  throw toMcpError(error);
}

/**
 * A Productive ID as the number `POST /bookings` expects in `attributes`.
 *
 * `Number('abc')` is NaN and JSON.stringify writes that as `null`, so a
 * mistyped ID would reach the API as a missing field and come back as a
 * confusing 422 about the person. Reject it here, where the field name is known.
 * Digits beyond `Number.MAX_SAFE_INTEGER` are rejected too: they would round to
 * a different ID, and the section tools also use the result in request paths.
 */
export function toNumericId(value: string, field: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `${field} must be a numeric Productive ID, got "${value}".`,
    );
  }
  return Number(trimmed);
}

/**
 * Match the caller's absence type against the org's list.
 *
 * Takes the events rather than fetching them: both callers need the full list
 * for something else as well -- naming types in the output, naming the types of
 * conflicting bookings -- so fetching here would double the calls.
 */
export function matchEvent(
  events: ProductiveEvent[],
  opts: { absence_type?: string; event_id?: string; includeArchived?: boolean },
): ProductiveEvent {
  if (opts.event_id) {
    const byId = events.find((e) => e.id === opts.event_id);
    if (!byId) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `No absence type with ID ${opts.event_id}. Call list_absence_types to see the available ones.`,
      );
    }
    return byId;
  }

  const needle = opts.absence_type ?? '';
  let match: ProductiveEvent | null;
  try {
    match = resolveAbsenceType(events, needle, { includeArchived: opts.includeArchived });
  } catch (error) {
    throw new McpError(
      ErrorCode.InvalidParams,
      error instanceof Error ? error.message : 'Ambiguous absence type',
    );
  }

  if (!match) {
    const available = events
      .filter((e) => opts.includeArchived || !e.attributes.archived_at)
      .map((e) => e.attributes.name)
      .join(', ');
    throw new McpError(
      ErrorCode.InvalidParams,
      `Unknown absence type "${needle}". Available in this organisation: ${available || 'none'}.`,
    );
  }
  return match;
}
