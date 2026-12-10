/**
 * Absence tools: discover the org's absence types, book an absence, read them back.
 *
 * Absence categories are never hardcoded here -- `GET /events` is the single
 * source of truth, resolved at call time. See docs/resource-management-spec.md.
 */
import { z } from 'zod';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { ProductiveAPIClient } from '../api/client.js';
import type { ProductiveBooking, ProductiveBookingCreate, ProductiveEvent } from '../api/types.js';
import {
  BOOKING_METHOD,
  classifyBooking,
  defaultBookingMethod,
  describeApprovalState,
  formatMinutes,
  isAbsenceBooking,
  isRemoteWorkEvent,
  remoteWorkEventIds,
  resolveAbsenceType,
} from '../api/bookings-client.js';
import { resolveAbsenceAmount, type AbsenceAmount } from './absence-amount.js';
import { parseDate } from './time-entries.js';
import { buildIncludeMap, resolveName } from './include-resolver.js';
import {
  coerceBoolean,
  describePerson,
  personPattern,
  resolvePersonId,
  rethrowToolError,
  toNumericId,
  type ToolResult,
} from './tool-helpers.js';

/**
 * Match the caller's absence type against the org's list.
 *
 * Takes the events rather than fetching them: both callers need the full list
 * for something else as well -- naming types in the output, naming the types of
 * conflicting bookings -- so fetching here would double the calls.
 */
function matchEvent(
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

// --- list_absence_types ------------------------------------------------------

const listAbsenceTypesSchema = z.object({
  include_archived: coerceBoolean.optional().default(false),
});

export async function listAbsenceTypesTool(
  client: ProductiveAPIClient,
  args: unknown,
): Promise<ToolResult> {
  try {
    const params = listAbsenceTypesSchema.parse(args);
    const response = await client.listEvents();
    const events = (response.data ?? []).filter(
      (e) => params.include_archived || !e.attributes.archived_at,
    );

    if (events.length === 0) {
      return { content: [{ type: 'text', text: 'No absence types are configured.' }] };
    }

    const lines = events.map((event) => {
      const a = event.attributes;
      const remote = isRemoteWorkEvent(event);
      const paid = a.event_type_id === 1 ? 'Paid' : a.event_type_id === 2 ? 'Unpaid' : 'Unknown';
      // Remote work events are *always* event_type_id 2 API-side (see
      // docs/api-spec/resources/events.yaml), so "Unpaid" would read as a claim
      // about working from home instead of the data-model artefact it is.
      const paidSegment = remote ? '' : `${paid} · `;
      const capped = a.limitation_type_id === 4 ? 'no allowance needed' : 'allowance required';
      const method = defaultBookingMethod(event);
      return `• ${a.name} (ID: ${event.id})
  ${remote ? 'Remote work' : 'Time off'} · ${paidSegment}${capped} · half days: ${a.half_day_bookings ? 'yes' : 'no'}
  Default booking method: ${method === BOOKING_METHOD.HOURS_PER_DAY ? '1 (hours per day)' : '3 (total hours)'}${
    a.archived_at ? '\n  ARCHIVED' : ''
  }`;
    });

    return {
      content: [
        {
          type: 'text',
          text: `${events.length} absence type${events.length !== 1 ? 's' : ''} configured:\n\n${lines.join('\n\n')}\n\nPass the name (or ID) to create_absence.`,
        },
      ],
    };
  } catch (error) {
    rethrowToolError(error);
  }
}

// --- create_absence ----------------------------------------------------------

const createAbsenceSchema = z
  .object({
    person_id: z.string().min(1).default('me'),
    absence_type: z.string().min(1).optional(),
    event_id: z.string().min(1).optional(),
    date_from: z.string().min(1, 'date_from is required'),
    date_to: z.string().min(1, 'date_to is required'),
    hours_per_day: z.coerce.number().positive().max(24).optional(),
    percentage: z.coerce.number().min(1).max(100).optional(),
    booking_method_id: z.coerce
      .number()
      .int()
      .refine((v) => v === 1 || v === 2 || v === 3, {
        message:
          'booking_method_id must be 1 (hours per day), 2 (percentage) or 3 (total hours) for absences',
      })
      .optional(),
    note: z.string().optional(),
    allow_overlap: coerceBoolean.optional().default(false),
    confirm: coerceBoolean.optional().default(false),
  })
  .refine((v) => v.absence_type || v.event_id, {
    message: 'Provide either absence_type (name) or event_id',
  });

/**
 * Absences this person already has in the requested period.
 *
 * The API takes the booking happily and says nothing, so a repeated confirm
 * writes the same week twice -- and get_capacity_overview then reports 80h of
 * absence in a 40h week and calls the person overbooked on the strength of a
 * duplicate. The date filters match on overlap, so what comes back is exactly
 * the conflicting set.
 */
async function overlappingAbsences(
  client: ProductiveAPIClient,
  personId: string,
  from: string,
  to: string,
  remoteEventIds: ReadonlySet<string>,
): Promise<ProductiveBooking[]> {
  try {
    const response = await client.listBookings({
      person_id: personId,
      after: from,
      before: to,
      limit: 50,
    });
    return (response.data ?? []).filter(
      (b) =>
        // Remote work is not absence anywhere else in this code, and it is not
        // counted against capacity -- so a home-office day is no reason to
        // refuse sick leave on top of it. Refusing would be a message about
        // double-counting that is not true of these two.
        classifyBooking(b, remoteEventIds) === 'time_off' &&
        !b.attributes.canceled &&
        !b.attributes.rejected,
    );
  } catch {
    // A conflict check must never be the reason a booking cannot be made.
    return [];
  }
}

/** One line per conflicting absence, for the preview and the refusal alike. */
function describeConflicts(conflicts: ProductiveBooking[], events: ProductiveEvent[]): string {
  return conflicts
    .map((b) => {
      const eventId = b.relationships?.event?.data?.id;
      const type = events.find((e) => e.id === eventId)?.attributes.name ?? 'absence';
      return `  • ${type}, ${b.attributes.started_on} to ${b.attributes.ended_on} (booking ${b.id})`;
    })
    .join('\n');
}

/** The amount lines of the preview: hours per day, or the percentage and its estimate. */
function describeAmount(amount: AbsenceAmount): string {
  if (amount.method !== BOOKING_METHOD.PERCENTAGE) {
    return `Hours per day: ${Math.round((amount.hoursPerDay ?? 0) * 100) / 100}`;
  }
  const estimate =
    amount.estimatedMinutes === null
      ? "Total: Productive computes it from the person's contract"
      : `Estimated total: ${formatMinutes(amount.estimatedMinutes)} (Productive computes the final figure from the person's contract)`;
  return `Amount: ${amount.percentage}% of contracted time per working day\n${estimate}`;
}

/** Percentage and Productive's own total, for a booking written with method 2. */
function bookedPercentage(booking: ProductiveBooking): string {
  const a = booking.attributes;
  if (a.booking_method_id !== BOOKING_METHOD.PERCENTAGE || typeof a.percentage !== 'number') {
    return '';
  }
  const total = typeof a.total_time === 'number' ? `\nTotal: ${formatMinutes(a.total_time)}` : '';
  return `\nAmount: ${a.percentage}%${total}`;
}

export async function createAbsenceTool(
  client: ProductiveAPIClient,
  args: unknown,
  config?: { PRODUCTIVE_USER_ID?: string },
): Promise<ToolResult> {
  try {
    const params = createAbsenceSchema.parse(args);
    const personId = resolvePersonId(params.person_id, config);

    const from = parseDate(params.date_from);
    const to = parseDate(params.date_to);
    if (to < from) {
      throw new McpError(ErrorCode.InvalidParams, `date_to (${to}) is before date_from (${from}).`);
    }

    // Fetched here rather than through findEvent, because the same list names
    // the types of any conflicting absences further down -- one call, not two.
    const events = (await client.listEvents()).data ?? [];
    const event = matchEvent(events, {
      absence_type: params.absence_type,
      event_id: params.event_id,
    });

    const slices = await personPattern(client, personId);
    const amount = resolveAbsenceAmount(params, event, slices, from, to);
    const { method, quantity, workingDays } = amount;

    const remoteTypeIds = new Set(events.filter(isRemoteWorkEvent).map((e) => e.id));
    const conflicts = await overlappingAbsences(client, personId, from, to, remoteTypeIds);

    if (!params.confirm) {
      const who = await describePerson(client, personId);
      const remoteHint = isRemoteWorkEvent(event)
        ? '\nThis type is remote work: it books working from home, not an absence — the person stays available.'
        : '';
      const conflictHint =
        conflicts.length > 0
          ? `\n\n⚠️ This period is already covered by ${conflicts.length} absence(s):\n${describeConflicts(conflicts, events)}\nBooking on top of them double-counts the time. Pass "allow_overlap": true if that is really what you want.`
          : '';
      return {
        content: [
          {
            type: 'text',
            text: `Absence ready to book:

Person: ${who}${params.person_id === 'me' ? ' (me)' : ''}
Type: ${event.attributes.name} (event ID ${event.id})${remoteHint}
Period: ${from} to ${to}
Working days: ${workingDays}
${describeAmount(amount)}
Booking method: ${method}
${params.note ? `Note: ${params.note}` : 'No note'}${conflictHint}

Whether this needs approval depends on the person's approval policy — the result will say.

Call again with "confirm": true to book it.`,
          },
        ],
      };
    }

    // Refused rather than warned: the API accepts the duplicate without a word,
    // and a repeated confirm is the easiest way to produce one. An override
    // stays available for the cases that are genuinely legitimate -- half days,
    // or two different types on the same day.
    if (conflicts.length > 0 && !params.allow_overlap) {
      throw new McpError(
        ErrorCode.InvalidParams,
        `This person already has ${conflicts.length} absence(s) covering ${from} to ${to}:\n${describeConflicts(conflicts, events)}\n` +
          'Booking again would count the same time twice. Change the dates, delete the existing entry with delete_booking, or pass "allow_overlap": true to book it anyway.',
      );
    }

    const payload: ProductiveBookingCreate = {
      data: {
        type: 'bookings',
        attributes: {
          // Number('abc') is NaN and serialises to null, which reaches the API
          // as a missing field and comes back as a misleading 422.
          person_id: toNumericId(personId, 'person_id'),
          event_id: toNumericId(event.id, 'event_id'),
          started_on: from,
          ended_on: to,
          booking_method_id: method,
          ...quantity,
          ...(params.note ? { note: params.note } : {}),
        },
      },
    };

    const created = await client.createBooking(payload);
    const state = describeApprovalState(created.data);
    const remote = isRemoteWorkEvent(event);

    // Say what was actually booked. "Absence booked" over a home-office entry
    // would be read back as time off by the next person -- and by the model.
    return {
      content: [
        {
          type: 'text',
          text: `${remote ? 'Remote work booked' : 'Absence booked'} (ID: ${created.data.id})

Type: ${event.attributes.name}${remote ? ' (remote work — the person is working, not away)' : ''}
Period: ${created.data.attributes.started_on} to ${created.data.attributes.ended_on}
Working days: ${created.data.attributes.total_working_days ?? workingDays}${bookedPercentage(created.data)}
Status: ${state}

${created.data.attributes.approved ? 'No approval was required for this person.' : `This is waiting for approval — it is not confirmed ${remote ? 'remote work' : 'time off'} yet.`}`,
        },
      ],
    };
  } catch (error) {
    rethrowToolError(error);
  }
}

// --- list_absences -----------------------------------------------------------

const listAbsencesSchema = z.object({
  person_id: z.string().optional(),
  date_from: z.string().optional(),
  date_to: z.string().optional(),
  absence_type: z.string().optional(),
  approval_status: z.enum(['approved', 'pending', 'rejected', 'canceled']).optional(),
  include_remote_work: coerceBoolean.optional().default(false),
  include_notes: coerceBoolean.optional().default(false),
  limit: z.coerce.number().min(1).max(200).default(50),
});

export async function listAbsencesTool(
  client: ProductiveAPIClient,
  args: unknown,
  config?: { PRODUCTIVE_USER_ID?: string },
): Promise<ToolResult> {
  try {
    const params = listAbsencesSchema.parse(args);
    const personId = params.person_id ? resolvePersonId(params.person_id, config) : undefined;

    // The absence types are needed anyway (names for the output, remote work
    // detection), and they double as the server-side filter: selecting every
    // event id returns exactly the absences. `filter[booking_type]` would be
    // the obvious choice and is documented, but the API accepts and then
    // ignores it -- every value answers the unfiltered set (verified live).
    const events = (await client.listEvents()).data ?? [];
    // Archived types are matched here but not in create_absence: a type that
    // was retired last year cannot be booked any more, but its bookings are
    // still history this tool is expected to list.
    const requested = params.absence_type
      ? matchEvent(events, { absence_type: params.absence_type, includeArchived: true })
      : null;
    const wanted = requested ? [requested] : events;

    // Asking for a remote work type by name has to override the default filter
    // below, otherwise that question is guaranteed an empty answer -- which
    // reads as "nobody works from home" rather than "you filtered it out".
    const remoteWasAskedFor = requested !== null && isRemoteWorkEvent(requested);

    const response = await client.listBookings({
      after: params.date_from ? parseDate(params.date_from) : undefined,
      before: params.date_to ? parseDate(params.date_to) : undefined,
      person_id: personId,
      event_id: wanted.map((e) => e.id).join(',') || undefined,
      approval_status: params.approval_status,
      limit: params.limit,
    });

    const fetched = response.data ?? [];

    // Kept as a safety net: an org with no event types configured sends no
    // filter at all, and project bookings would otherwise come through.
    let absences = fetched.filter(isAbsenceBooking);

    // Both sources carry the same `absence_type`; taking the union means a
    // booking still classifies if either the sideload or the type list misses it.
    const remoteIds = remoteWorkEventIds(response.included);
    for (const event of events) if (isRemoteWorkEvent(event)) remoteIds.add(event.id);

    // Remote work shares the absence resource but means the person is working.
    // Listing it under "who is off next week?" would report present people as
    // away, so it is hidden unless it was explicitly asked for.
    let hiddenRemote = 0;
    if (!params.include_remote_work && !remoteWasAskedFor) {
      const kept = absences.filter((b) => classifyBooking(b, remoteIds) !== 'remote_work');
      hiddenRemote = absences.length - kept.length;
      absences = kept;
    }
    const remoteNote = hiddenRemote
      ? ` ${hiddenRemote} remote work booking${hiddenRemote !== 1 ? 's' : ''} hidden — pass include_remote_work: true to include working from home.`
      : remoteWasAskedFor
        ? ' This type is remote work, so working-from-home bookings are included.'
        : '';

    // The page holds absences only now, so a full one means the limit is what
    // cut the list short. The slice just holds the tool to its own promise if
    // the API ever hands back more rows than page[size] asked for.
    const moreAvailable = fetched.length >= params.limit;
    absences = absences.slice(0, params.limit);

    if (absences.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: `No absences found for these filters.${remoteNote}\n\nNote: a regular API token only sees its own resource planning, so an empty result does not prove none exist for other people.`,
          },
        ],
      };
    }

    const names = buildIncludeMap(response.included);
    const lines = absences.map((booking) => {
      const a = booking.attributes;
      const pid = booking.relationships?.person?.data?.id;
      const eid = booking.relationships?.event?.data?.id;
      const person = resolveName(names, 'people', pid) ?? pid ?? 'Unknown';
      const type = resolveName(names, 'events', eid) ?? `event ${eid ?? '?'}`;
      const total = typeof a.total_time === 'number' ? ` · ${formatMinutes(a.total_time)}` : '';
      // Keyed on the method, not on the field: a booking switched to hours can
      // still carry its old percentage, and showing it would misstate the amount.
      const share =
        a.booking_method_id === BOOKING_METHOD.PERCENTAGE && typeof a.percentage === 'number'
          ? ` · ${a.percentage}%`
          : '';

      return `• ${person} — ${type} (ID: ${booking.id})
  ${a.started_on} to ${a.ended_on}${share} · ${a.total_working_days ?? '?'} working day(s)${total}
  Status: ${describeApprovalState(booking, { includeReason: params.include_notes })}${params.include_notes && a.note ? `\n  Note: ${a.note}` : ''}`;
    });

    return {
      content: [
        {
          type: 'text',
          text: `${absences.length} absence${absences.length !== 1 ? 's' : ''} found:\n\n${lines.join('\n\n')}\n\nOnly bookings visible to the calling token are listed.${moreAvailable ? ' There may be more -- raise limit or narrow the date range.' : ''}${remoteNote}`,
        },
      ],
    };
  } catch (error) {
    rethrowToolError(error);
  }
}

// --- definitions -------------------------------------------------------------

export const listAbsenceTypesDefinition = {
  name: 'list_absence_types',
  description:
    'List the absence types configured in this Productive organisation (vacation, sick leave, and so on) with their IDs. Call this first when booking an absence: the types are organisation-specific and must be read at runtime rather than assumed. Each type is marked as time off or as remote work (working from home, which means the person is present). Feed the name or ID into create_absence.',
  inputSchema: {
    type: 'object',
    properties: {
      include_archived: {
        type: 'boolean',
        description: 'Include archived absence types (default false)',
        default: false,
      },
    },
    required: [],
  },
  annotations: { title: 'List absence types', readOnlyHint: true, openWorldHint: true },
};

export const createAbsenceDefinition = {
  name: 'create_absence',
  description:
    'Book an absence (vacation, sick leave, unpaid leave, ...) for a person over a date range. Requires confirmation: the first call returns a summary, then repeat with "confirm": true to write it. Identify the type with absence_type (name, matched against list_absence_types) or event_id. A booked absence is NOT automatically approved — whether it needs approval depends on the person\'s approval policy, and the result reports the actual status. An absence that overlaps one the person already has is refused unless allow_overlap is passed. For a partial absence (e.g. partial incapacity to work) pass percentage: it books a share of the person\'s contracted time per working day, exactly like "% for N days" in the Productive UI.',
  inputSchema: {
    type: 'object',
    properties: {
      person_id: {
        type: 'string',
        description: 'Person the absence is for. "me" uses PRODUCTIVE_USER_ID. Default "me".',
        default: 'me',
      },
      absence_type: {
        type: 'string',
        description:
          'Absence type by name, matched case-insensitively against list_absence_types. Either this or event_id is required.',
      },
      event_id: {
        type: 'string',
        description: 'Absence type by ID, as returned by list_absence_types.',
      },
      date_from: {
        type: 'string',
        description: 'First day. Accepts "today", "yesterday" or YYYY-MM-DD (required)',
      },
      date_to: {
        type: 'string',
        description: 'Last day, inclusive. Same formats as date_from (required)',
      },
      hours_per_day: {
        type: 'number',
        description:
          "Hours absent per working day. Defaults to the person's own contracted hours for that day, so part-time contracts are not overstated. Cannot be combined with percentage.",
      },
      percentage: {
        type: 'number',
        description:
          'Share of the contracted time absent on each working day (1-100), e.g. 20 for a 20 % partial incapacity to work. Books with booking method 2; Productive computes the total hours from the contract. Cannot be combined with hours_per_day.',
        minimum: 1,
        maximum: 100,
      },
      booking_method_id: {
        type: 'number',
        description:
          'Override the booking method: 1 = hours per day, 2 = percentage (needs percentage), 3 = total hours. Derived from the absence type when omitted, and 2 whenever percentage is set.',
        enum: [1, 2, 3],
      },
      note: { type: 'string', description: 'Optional note' },
      allow_overlap: {
        type: 'boolean',
        description:
          'Book even though the person already has an absence in this period. Off by default: the API accepts duplicates silently and they are then counted twice.',
        default: false,
      },
      confirm: {
        type: 'boolean',
        description: 'Set true to actually book. Call without it first to preview.',
        default: false,
      },
    },
    required: ['date_from', 'date_to'],
  },
  annotations: {
    title: 'Create absence',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
};

export const listAbsencesDefinition = {
  name: 'list_absences',
  description:
    'Read booked absences, filtered by person, date range, type or approval status — for questions like "who is off next week?" or "am I already booked?". Returns person, period, type and approval status. Remote work (working from home) is booked as the same kind of record but means the person is present and working, so it is left out unless include_remote_work is set. Note that a regular API token only sees its own resource planning, so an empty result does not prove nothing exists for other people.',
  inputSchema: {
    type: 'object',
    properties: {
      person_id: {
        type: 'string',
        description: 'Filter by person. "me" uses PRODUCTIVE_USER_ID. Omit for everything visible.',
      },
      date_from: { type: 'string', description: 'Only absences after this date (YYYY-MM-DD)' },
      date_to: { type: 'string', description: 'Only absences before this date (YYYY-MM-DD)' },
      absence_type: {
        type: 'string',
        description: 'Filter by absence type name, matched against list_absence_types',
      },
      approval_status: {
        type: 'string',
        description: 'Filter by approval status',
        enum: ['approved', 'pending', 'rejected', 'canceled'],
      },
      include_remote_work: {
        type: 'boolean',
        description:
          'Include remote work (working from home) bookings. Off by default: those people are working, not away. Ignored when absence_type names a remote work type, which is then always included.',
        default: false,
      },
      include_notes: {
        type: 'boolean',
        description:
          'Include the free-text note of each absence. Off by default: notes can carry sensitive personal detail.',
        default: false,
      },
      limit: {
        type: 'number',
        description: 'Number of absences to return (1-200)',
        minimum: 1,
        maximum: 200,
        default: 50,
      },
    },
    required: [],
  },
  annotations: { title: 'List absences', readOnlyHint: true, openWorldHint: true },
};
