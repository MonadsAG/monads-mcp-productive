/**
 * Input parsing and the answer envelope shared by the finance tools.
 */
import { z } from 'zod';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import {
  DEFAULT_ROW_LIMIT,
  FINANCE_SCHEMA_VERSION,
  MAX_ROW_LIMIT,
  paginate,
} from '../api/finance-common.js';
import { dateInTimeZone, timestampInTimeZone } from '../api/utilization-periods.js';
import { DEFAULT_TIMEZONE } from '../config/utilization-config.js';
import type { ToolResult } from './tool-helpers.js';
import type { FinanceWarning } from './finance-data.js';

/** The deployment settings the finance tools read; a subset of both configs. */
export interface FinanceToolConfig {
  PRODUCTIVE_USER_ID?: string;
  PRODUCTIVE_TIMEZONE?: string;
}

/** The currency the meta block names when no row carries one. */
const DEFAULT_CURRENCY = 'CHF';

function isCalendarDate(value: string): boolean {
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().startsWith(value);
}

export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD')
  .refine(isCalendarDate, 'not a calendar date');

export const pagingFields = {
  limit: z.coerce.number().int().min(1).max(MAX_ROW_LIMIT).default(DEFAULT_ROW_LIMIT),
  cursor: z.string().optional(),
};

export const scopeFields = {
  company_id: z.coerce.string().min(1).optional(),
  organization: z.string().min(1).optional(),
};

export function timezoneOf(config: FinanceToolConfig): string {
  return config.PRODUCTIVE_TIMEZONE?.trim() || DEFAULT_TIMEZONE;
}

export function todayIn(config: FinanceToolConfig, now: Date): string {
  return dateInTimeZone(now, timezoneOf(config));
}

export interface FinanceMeta {
  [key: string]: unknown;
  schema_version: string;
  definition_version: string;
  as_of: string;
  generated_at: string;
  timezone: string;
  currency: string;
  truncated: boolean;
  next_cursor: string | null;
  warnings: FinanceWarning[];
}

export interface FinanceResult<Row> {
  [key: string]: unknown;
  meta: FinanceMeta;
  rows: Row[];
}

export interface EnvelopeInput<Row> {
  definitionVersion: string;
  asOf: string;
  rows: Row[];
  /** Currency of every row, for the meta block (a budget row names none itself). */
  currencies: string[];
  limit: number;
  cursor: string | undefined;
  truncated: boolean;
  warnings: FinanceWarning[];
  config: FinanceToolConfig;
  now: Date;
}

/** Page the sorted rows and wrap them in the meta block every finance tool returns. */
export function envelope<Row>(input: EnvelopeInput<Row>): FinanceResult<Row> {
  let page: { rows: Row[]; nextCursor: string | null };
  try {
    page = paginate(input.rows, input.limit, input.cursor);
  } catch (error) {
    throw new McpError(ErrorCode.InvalidParams, (error as Error).message);
  }
  const currencies = [...new Set(input.currencies)].sort();
  const warnings = [...input.warnings];
  if (currencies.length > 1) {
    warnings.push({
      code: 'mixed_currencies',
      message: `Rows carry ${currencies.join(', ')}; amounts are per row currency and must not be summed across currencies.`,
    });
  }
  const timezone = timezoneOf(input.config);
  return {
    meta: {
      schema_version: FINANCE_SCHEMA_VERSION,
      definition_version: input.definitionVersion,
      as_of: input.asOf,
      generated_at: timestampInTimeZone(input.now, timezone),
      timezone,
      currency: currencies.length === 1 ? currencies[0] : DEFAULT_CURRENCY,
      truncated: input.truncated,
      next_cursor: page.nextCursor,
      warnings,
    },
    rows: page.rows,
  };
}

/** The MCP answer: the JSON as text for older clients, plus structuredContent. */
export function structuredResult(result: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(result) }],
    structuredContent: result,
  };
}
