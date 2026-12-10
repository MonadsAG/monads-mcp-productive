/**
 * `get_utilization`: utilization KPIs per person and period, as JSON.
 *
 * Three layers, kept apart on purpose: the KPI arithmetic is pure and lives in
 * api/utilization.ts, the Productive reads are in ./utilization-data.ts, and
 * this file only parses the input, wires the two together and shapes the
 * answer. The contract (input and output schema) is ./utilization-schema.ts.
 */
import { z } from 'zod';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { ProductiveAPIClient } from '../api/client.js';
import {
  computeRow,
  DEFINITION_VERSION,
  SCHEMA_VERSION,
  type UtilizationRow,
  type UtilizationSettings,
} from '../api/utilization.js';
import { dateInTimeZone, splitPeriods, timestampInTimeZone } from '../api/utilization-periods.js';
import { DEFAULT_TIMEZONE, parseIdList } from '../config/utilization-config.js';
import { coerceBoolean, rethrowToolError, type ToolResult } from './tool-helpers.js';
import { utilizationInputSchema, utilizationOutputSchema } from './utilization-schema.js';
import {
  gatherUtilizationData,
  resolveAudience,
  type UtilizationData,
  type Warning,
} from './utilization-data.js';

/** Longest window one call may cover: a year, plus a leap day. */
const MAX_WINDOW_DAYS = 366;

/** True for a real calendar date: 2026-02-30 parses, but rolls over to March. */
function isCalendarDate(value: string): boolean {
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

// Zod runs refinements even after the regex failed, so the calendar check has
// to cope with any string on its own rather than lean on the format check.
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD')
  .refine(isCalendarDate, 'not a calendar date');

const inputSchema = z.object({
  date_from: isoDate,
  date_to: isoDate,
  group_by: z.enum(['person', 'person_period']).default('person'),
  period: z.enum(['week', 'month']).default('month'),
  person_ids: z
    .preprocess(
      (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()) : v),
      z.array(z.string().min(1)),
    )
    .optional(),
  include_forecast: coerceBoolean.optional().default(false),
});

type Input = z.infer<typeof inputSchema>;

/** The deployment settings this tool reads; a subset of both configs. */
export interface UtilizationToolConfig {
  PRODUCTIVE_USER_ID?: string;
  PRODUCTIVE_HOLIDAY_EVENT_IDS?: string;
  PRODUCTIVE_ABSENCE_SERVICE_IDS?: string;
  PRODUCTIVE_TEAM_VIEW_ROLE_IDS?: string;
  PRODUCTIVE_TIMEZONE?: string;
}

export interface UtilizationResult {
  [key: string]: unknown;
  meta: {
    schema_version: string;
    definition_version: string;
    date_from: string;
    date_to: string;
    generated_at: string;
    timezone: string;
    truncated: boolean;
    warnings: Warning[];
  };
  rows: UtilizationRow[];
}

function parseInput(args: unknown): Input {
  const params = inputSchema.parse(args);
  if (params.date_to < params.date_from) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `date_to (${params.date_to}) is before date_from (${params.date_from}).`,
    );
  }
  const days =
    (Date.parse(`${params.date_to}T00:00:00Z`) - Date.parse(`${params.date_from}T00:00:00Z`)) /
      86_400_000 +
    1;
  if (days > MAX_WINDOW_DAYS) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `The range covers ${days} days; at most ${MAX_WINDOW_DAYS} per call. Split it, e.g. per year.`,
    );
  }
  return params;
}

function buildRows(
  data: UtilizationData,
  params: Input,
  settings: UtilizationSettings,
): UtilizationRow[] {
  const periods = splitPeriods(params.date_from, params.date_to, params.group_by, params.period);
  const people = [...data.people].sort(
    (a, b) => a.name.localeCompare(b.name, 'de') || a.id.localeCompare(b.id),
  );
  return people.flatMap((person) =>
    periods.map((period) =>
      computeRow(
        person,
        period,
        {
          bookings: data.bookingsByPerson.get(person.id) ?? [],
          entries: data.entriesByPerson.get(person.id) ?? [],
        },
        settings,
      ),
    ),
  );
}

function configWarnings(holidayEventIds: ReadonlySet<string>): Warning[] {
  if (holidayEventIds.size > 0) return [];
  return [
    {
      code: 'holiday_types_not_configured',
      message:
        'PRODUCTIVE_HOLIDAY_EVENT_IDS is not set, so booked public holidays are reported under absence_h and holidays_h is 0. capacity_net_h is unaffected.',
    },
  ];
}

/**
 * Run the report. `now` is injectable so tests can pin "today"; the tool
 * itself always passes the current time.
 */
export async function getUtilization(
  client: ProductiveAPIClient,
  args: unknown,
  config: UtilizationToolConfig = {},
  now: Date = new Date(),
): Promise<UtilizationResult> {
  const params = parseInput(args);
  const timezone = config.PRODUCTIVE_TIMEZONE?.trim() || DEFAULT_TIMEZONE;
  const holidayEventIds = parseIdList(config.PRODUCTIVE_HOLIDAY_EVENT_IDS);

  const audience = await resolveAudience(
    client,
    config.PRODUCTIVE_USER_ID,
    parseIdList(config.PRODUCTIVE_TEAM_VIEW_ROLE_IDS),
    params.person_ids,
  );
  const data = await gatherUtilizationData(client, audience, {
    start: params.date_from,
    end: params.date_to,
  });

  const settings: UtilizationSettings = {
    holidayEventIds,
    absenceServiceIds: parseIdList(config.PRODUCTIVE_ABSENCE_SERVICE_IDS),
    remoteEventIds: data.remoteEventIds,
    today: dateInTimeZone(now, timezone),
    includeForecast: params.include_forecast,
  };

  return {
    meta: {
      schema_version: SCHEMA_VERSION,
      definition_version: DEFINITION_VERSION,
      date_from: params.date_from,
      date_to: params.date_to,
      generated_at: timestampInTimeZone(now, timezone),
      timezone,
      truncated: data.truncated,
      warnings: [...audience.warnings, ...configWarnings(holidayEventIds), ...data.warnings],
    },
    rows: buildRows(data, params, settings),
  };
}

export async function getUtilizationTool(
  client: ProductiveAPIClient,
  args: unknown,
  config?: UtilizationToolConfig,
): Promise<ToolResult> {
  try {
    const result = await getUtilization(client, args, config);
    return {
      content: [{ type: 'text', text: JSON.stringify(result) }],
      structuredContent: result,
    };
  } catch (error) {
    rethrowToolError(error);
  }
}

export const getUtilizationDefinition = {
  name: 'get_utilization',
  description:
    'Utilization KPIs per employee as structured JSON, computed server-side: gross and net capacity (working pattern minus booked holidays and absences), tracked and billable time, total and billable utilization, timesheet completeness, an optional forecast from project bookings, and data-quality flags. One flat row per person, or per person and week/month. Use it for utilization dashboards and questions such as "how billable was the team in November?". Hours are decimal numbers and ratios are unrounded values between 0 and 1 -- round only for display. Not for listing individual time entries (list_time_entries) or planning free capacity (get_capacity_overview). Read-only. Absence notes and reasons are never returned. Callers whose role is not configured for the team view get their own row only.',
  inputSchema: utilizationInputSchema,
  outputSchema: utilizationOutputSchema,
  annotations: { title: 'Utilization KPIs', readOnlyHint: true, openWorldHint: true },
};
