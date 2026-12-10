/** MCP definitions for the entitlement tools (handlers: ./entitlements.ts). */

const confirmProperty = {
  type: 'boolean',
  description: 'Set true to write. Call without it first to see the preview.',
  default: false,
} as const;

export const listEntitlementsDefinition = {
  name: 'list_entitlements',
  description:
    'Show time-off allowances (e.g. vacation days, "Ferienguthaben"): per person and absence type the allowance, what is taken (approved plus pending absences) and what remains. By default only allowances whose period covers today; pass date for another day or include_all_periods for every year. Days-limited types are in days, hours-limited ones in hours.',
  inputSchema: {
    type: 'object',
    properties: {
      person_id: {
        type: 'string',
        description: 'Person ID, or "me". Omit for everyone the token may see.',
      },
      absence_type: {
        type: 'string',
        description: 'Absence type name or part of it (see list_absence_types), e.g. "Vacation".',
      },
      date: {
        type: 'string',
        description: 'Only allowances covering this date (YYYY-MM-DD, default today).',
      },
      include_all_periods: {
        type: 'boolean',
        description: 'List allowances of every period instead of those covering one date.',
        default: false,
      },
    },
    required: [],
  },
  annotations: { title: 'List time-off allowances', readOnlyHint: true, openWorldHint: true },
};

export const updateEntitlementDefinition = {
  name: 'update_entitlement',
  description:
    'Change a time-off allowance: set a new total (allocated) or add/subtract (adjust_by, e.g. 2 or -1.5), move its period, or edit its note. Identify it by entitlement_id, or by person_id + absence_type (+ date, default today). Amounts are days (whole or half) for days-limited types and hours for hours-limited ones. The allowance cannot go below what is already taken. Requires confirmation: the first call previews old and new allowance and remaining balance, then repeat with "confirm": true.',
  inputSchema: {
    type: 'object',
    properties: {
      entitlement_id: { type: 'string', description: 'ID from list_entitlements.' },
      person_id: { type: 'string', description: 'Person ID or "me" (with absence_type).' },
      absence_type: { type: 'string', description: 'Absence type name (with person_id).' },
      date: {
        type: 'string',
        description: 'Pick the allowance covering this date (default today).',
      },
      allocated: { type: 'number', description: 'New total allowance.' },
      adjust_by: { type: 'number', description: 'Change to the allowance, positive or negative.' },
      start_date: { type: 'string', description: 'New period start (YYYY-MM-DD).' },
      end_date: { type: 'string', description: 'New period end (YYYY-MM-DD).' },
      note: { type: 'string', description: 'New note; empty string clears it.' },
      confirm: confirmProperty,
    },
    required: [],
  },
  annotations: {
    title: 'Update time-off allowance',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
};

export const createEntitlementDefinition = {
  name: 'create_entitlement',
  description:
    'Grant a person a time-off allowance for a capped absence type over a period, e.g. 25 vacation days for 2027. Needed before absences of a capped type can be booked. Refuses unlimited types, and refuses when the person already has an allowance of that type overlapping the period unless allow_overlap is set (Productive would silently count both). Requires confirmation: the first call previews, then repeat with "confirm": true.',
  inputSchema: {
    type: 'object',
    properties: {
      person_id: { type: 'string', description: 'Person ID or "me" (required).' },
      absence_type: {
        type: 'string',
        description: 'Absence type name (required), see list_absence_types.',
      },
      start_date: { type: 'string', description: 'Period start, YYYY-MM-DD (required).' },
      end_date: { type: 'string', description: 'Period end, YYYY-MM-DD (required).' },
      allocated: {
        type: 'number',
        description: 'Allowance: days (whole or half) or hours, depending on the type (required).',
      },
      note: { type: 'string', description: 'Optional note, e.g. "incl. 3 days carried over".' },
      allow_overlap: {
        type: 'boolean',
        description: 'Allow a second allowance of the same type overlapping an existing one.',
        default: false,
      },
      confirm: confirmProperty,
    },
    required: ['person_id', 'absence_type', 'start_date', 'end_date', 'allocated'],
  },
  annotations: {
    title: 'Create time-off allowance',
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
};
