/**
 * The contract of `get_utilization`: input and output as JSON Schema.
 *
 * The output schema is served to clients as the tool's `outputSchema`, so it
 * ships with the code and every client can validate a response against it;
 * tests/unit/utilization-tool.test.ts does exactly that. Changing a field here
 * is a change of the public contract: additive changes bump the minor of
 * SCHEMA_VERSION, anything else the major.
 */
import { SCHEMA_VERSION } from '../api/utilization.js';

const hours = { type: 'number' } as const;
const nullableHours = { type: ['number', 'null'] } as const;
const nullableRatio = {
  type: ['number', 'null'],
  description: 'Share between 0 and 1 (may exceed 1), unrounded; null when not computable',
} as const;

const DATA_QUALITY_FLAGS = [
  'no_working_pattern',
  'implausible_working_pattern',
  'pending_absences',
  'absence_booked_as_time',
  'incomplete_timesheet',
  'entry_or_exit_in_period',
] as const;

const WARNING_CODES = [
  'truncated',
  'count_mismatch',
  'holiday_types_not_configured',
  'restricted_to_caller',
] as const;

const rowSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'person_id',
    'person_name',
    'role',
    'company',
    'period_start',
    'period_end',
    'capacity_gross_h',
    'holidays_h',
    'absence_h',
    'capacity_net_h',
    'booked_h',
    'billable_h',
    'nonbillable_h',
    'utilization_total',
    'utilization_billable',
    'completeness',
    'forecast_booked_h',
    'forecast_utilization',
    'data_quality_flags',
  ],
  properties: {
    person_id: { type: 'string' },
    person_name: { type: 'string' },
    role: { type: ['string', 'null'], description: 'Job title of the person in Productive' },
    company: { type: ['string', 'null'], description: 'Subsidiary of the person, if set' },
    period_start: { type: 'string', format: 'date' },
    period_end: { type: 'string', format: 'date' },
    capacity_gross_h: {
      ...nullableHours,
      description: 'Working pattern x days; null without a pattern',
    },
    holidays_h: { ...hours, description: 'Approved absences of a public-holiday type' },
    absence_h: {
      ...hours,
      description: 'Other approved time off, plus time on absence services',
    },
    capacity_net_h: { ...nullableHours, description: 'gross - holidays - absence' },
    booked_h: { ...hours, description: 'Tracked time, without absence services' },
    billable_h: { ...hours, description: 'Sum of billable_time of those entries' },
    nonbillable_h: {
      ...hours,
      description: 'booked - billable; negative when billable was rounded up',
    },
    utilization_total: nullableRatio,
    utilization_billable: nullableRatio,
    completeness: nullableRatio,
    forecast_booked_h: nullableHours,
    forecast_utilization: nullableRatio,
    data_quality_flags: {
      type: 'array',
      items: { type: 'string', enum: [...DATA_QUALITY_FLAGS] },
    },
  },
} as const;

export const utilizationOutputSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['meta', 'rows'],
  properties: {
    meta: {
      type: 'object',
      additionalProperties: false,
      required: [
        'schema_version',
        'definition_version',
        'date_from',
        'date_to',
        'generated_at',
        'timezone',
        'truncated',
        'warnings',
      ],
      properties: {
        schema_version: { type: 'string', const: SCHEMA_VERSION },
        definition_version: { type: 'string' },
        date_from: { type: 'string', format: 'date' },
        date_to: { type: 'string', format: 'date' },
        generated_at: { type: 'string', format: 'date-time' },
        timezone: { type: 'string' },
        truncated: {
          type: 'boolean',
          description: 'True only when data is really missing -- every figure is then partial',
        },
        warnings: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['code', 'message'],
            properties: {
              code: { type: 'string', enum: [...WARNING_CODES] },
              message: { type: 'string' },
            },
          },
        },
      },
    },
    rows: { type: 'array', items: rowSchema },
  },
} as const;

export type WarningCode = (typeof WARNING_CODES)[number];

export const utilizationInputSchema = {
  type: 'object',
  properties: {
    date_from: { type: 'string', description: 'Start of the range, inclusive (YYYY-MM-DD)' },
    date_to: { type: 'string', description: 'End of the range, inclusive (YYYY-MM-DD)' },
    group_by: {
      type: 'string',
      enum: ['person', 'person_period'],
      default: 'person',
      description: 'One row per person, or one per person and period',
    },
    period: {
      type: 'string',
      enum: ['week', 'month'],
      default: 'month',
      description: 'Period length for person_period: ISO weeks (Mon-Sun) or calendar months',
    },
    person_ids: {
      type: 'array',
      items: { type: 'string' },
      description: 'Only these people (default: every employee the caller may see)',
    },
    include_forecast: {
      type: 'boolean',
      default: false,
      description: 'Fill the forecast fields from firm project bookings from today on',
    },
  },
  required: ['date_from', 'date_to'],
} as const;
