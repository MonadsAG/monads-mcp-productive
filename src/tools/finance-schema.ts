/**
 * The contracts of the finance tools (`get_receivables`, `get_budget_status`,
 * `get_unbilled_time`): input and output as JSON Schema.
 *
 * Served as each tool's `outputSchema`, so clients can validate a response;
 * the unit tests do exactly that. Changing a field is a change of the public
 * contract: additive changes bump the minor of FINANCE_SCHEMA_VERSION,
 * anything else the major.
 */
import { FINANCE_SCHEMA_VERSION, MAX_ROW_LIMIT, DEFAULT_ROW_LIMIT } from '../api/finance-common.js';
import { FINANCE_WARNING_CODES } from './finance-data.js';

const str = { type: 'string' } as const;
const nstr = { type: ['string', 'null'] } as const;
const num = { type: 'number' } as const;
const nnum = { type: ['number', 'null'] } as const;
const date = { type: 'string', format: 'date' } as const;
const ndate = { type: ['string', 'null'], format: 'date' } as const;
const flags = (values: readonly string[]) =>
  ({ type: 'array', items: { type: 'string', enum: [...values] } }) as const;

const metaSchema = {
  type: 'object',
  additionalProperties: false,
  required: [
    'schema_version',
    'definition_version',
    'as_of',
    'generated_at',
    'timezone',
    'currency',
    'truncated',
    'next_cursor',
    'warnings',
  ],
  properties: {
    schema_version: { type: 'string', const: FINANCE_SCHEMA_VERSION },
    definition_version: str,
    as_of: date,
    generated_at: { type: 'string', format: 'date-time' },
    timezone: str,
    currency: { ...str, description: 'Currency of the amounts; see the mixed_currencies warning' },
    truncated: {
      type: 'boolean',
      description: 'True only when data is really missing -- every figure is then partial',
    },
    next_cursor: {
      ...nstr,
      description: 'Pass as cursor for the next rows; null on the last page',
    },
    warnings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['code', 'message'],
        properties: { code: { type: 'string', enum: [...FINANCE_WARNING_CODES] }, message: str },
      },
    },
  },
} as const;

function output(row: { required: readonly string[]; properties: Record<string, unknown> }) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['meta', 'rows'],
    properties: {
      meta: metaSchema,
      rows: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: [...row.required],
          properties: row.properties,
        },
      },
    },
  } as const;
}

export const RECEIVABLE_FLAGS = [
  'no_payment_terms',
  'paid_without_payment_date',
  'amount_mismatch',
  'due_date_differs_from_terms',
  'written_off',
  'credit_note',
  'no_budget',
  'paid_before_invoice_date',
  'name_missing',
] as const;

const receivableProps = {
  invoice_id: str,
  invoice_number: str,
  organization: str,
  company_id: str,
  company_name: str,
  budget_ids: { type: 'array', items: str },
  budget_names: { type: 'array', items: str, description: 'Same order as budget_ids' },
  invoice_date: date,
  payment_terms_days: nnum,
  due_date: { ...ndate, description: "Productive's due date, else invoice date + terms" },
  currency: str,
  amount_net: num,
  amount_tax: num,
  amount_gross: num,
  amount_paid: { ...num, description: 'Sum of payments received up to as_of' },
  amount_open: { ...num, description: 'Gross still open as of as_of' },
  amount_open_net: { ...num, description: 'amount_open x net / gross' },
  payment_status: { type: 'string', enum: ['unpaid', 'partially_paid', 'paid'] },
  last_payment_date: ndate,
  days_overdue: { ...num, description: 'as_of - due_date, at least 0; 0 when paid' },
  aging_bucket: { type: 'string', enum: ['not_due', '1_30', '31_60', 'over_60'] },
  days_to_payment: { ...nnum, description: 'Paid only: last_payment_date - invoice_date' },
  data_quality_flags: flags(RECEIVABLE_FLAGS),
};

export const receivablesOutputSchema = output({
  required: Object.keys(receivableProps),
  properties: receivableProps,
});

export const BUDGET_FLAGS = [
  'no_cap',
  'no_end_date',
  'bookings_after_end',
  'service_without_billable_flag',
  'ended_but_open',
  'no_project',
  'not_hour_based',
  'name_missing',
] as const;

const budgetProps = {
  budget_id: str,
  budget_name: str,
  organization: str,
  company_id: str,
  company_name: str,
  project_id: nstr,
  project_name: nstr,
  responsible_id: nstr,
  responsible_name: nstr,
  billing_model: { type: 'string', enum: ['time_and_materials', 'fixed_price', 'mixed', 'none'] },
  basis: { type: 'string', enum: ['hours', 'amount'] },
  start_date: ndate,
  end_date: ndate,
  cap_h: nnum,
  cap_amount: nnum,
  used_h: { ...num, description: 'Tracked hours up to as_of' },
  used_amount: { ...num, description: 'Value consumed up to as_of' },
  remaining_h: nnum,
  remaining_amount: nnum,
  burn_ratio: { ...nnum, description: 'used / cap on basis, unrounded; null without a cap' },
  avg_weekly_burn: { ...nnum, description: 'Average per week over the burn window, on basis' },
  forecast_exhaustion_date: ndate,
  days_exhaustion_before_end: nnum,
  invoiced_amount: { ...num, description: 'Net of finalized invoices dated up to as_of' },
  unbilled_amount: num,
  planned_h_next_4w: { ...num, description: 'Firm project bookings in the 28 days from as_of' },
  data_quality_flags: flags(BUDGET_FLAGS),
};

export const budgetStatusOutputSchema = output({
  required: Object.keys(budgetProps),
  properties: budgetProps,
});

export const UNBILLED_FLAGS = [
  'no_price_on_service',
  'fixed_price_budget',
  'name_missing',
] as const;

const unbilledProps = {
  budget_id: str,
  budget_name: str,
  organization: str,
  company_id: str,
  company_name: str,
  service_id: nstr,
  service_name: nstr,
  person_id: nstr,
  person_name: nstr,
  unbilled_h: { ...num, description: 'Billable hours on no invoice' },
  unbilled_amount: { ...num, description: 'unbilled_h x service price (time and materials only)' },
  on_draft_h: num,
  on_draft_amount: num,
  approved_h: num,
  unapproved_h: num,
  oldest_entry_date: ndate,
  currency: str,
  data_quality_flags: flags(UNBILLED_FLAGS),
};

export const unbilledOutputSchema = output({
  required: Object.keys(unbilledProps),
  properties: unbilledProps,
});

const paging = {
  limit: {
    type: 'number',
    minimum: 1,
    maximum: MAX_ROW_LIMIT,
    default: DEFAULT_ROW_LIMIT,
    description: `Rows per call (1-${MAX_ROW_LIMIT})`,
  },
  cursor: { type: 'string', description: 'next_cursor of the previous call' },
} as const;

const scope = {
  company_id: { type: 'string', description: 'Only this client company (list_companies)' },
  organization: {
    type: 'string',
    description: 'Only this organization (Productive subsidiary name, e.g. "Monads")',
  },
} as const;

export const receivablesInputSchema = {
  type: 'object',
  properties: {
    as_of: { type: 'string', description: 'Reference date (YYYY-MM-DD), default today' },
    status: {
      type: 'string',
      enum: ['open', 'paid', 'all'],
      default: 'open',
      description: 'open = unpaid and partially paid',
    },
    paid_from: {
      type: 'string',
      description: 'With paid/all: only invoices paid on or after this date (DSO window)',
    },
    ...scope,
    ...paging,
  },
} as const;

export const budgetStatusInputSchema = {
  type: 'object',
  properties: {
    as_of: { type: 'string', description: 'Reference date (YYYY-MM-DD), default today' },
    include_closed: { type: 'boolean', default: false },
    burn_window_weeks: {
      type: 'number',
      minimum: 1,
      maximum: 52,
      default: 4,
      description: 'Weeks before as_of for the average weekly burn',
    },
    budget_type: { type: 'string', enum: ['client', 'internal', 'all'], default: 'client' },
    ...scope,
    ...paging,
  },
} as const;

export const unbilledInputSchema = {
  type: 'object',
  properties: {
    date_to: {
      type: 'string',
      description: 'Entries up to and including (YYYY-MM-DD), default today',
    },
    date_from: { type: 'string', description: 'Optional lower bound; default: everything open' },
    group_by: {
      type: 'string',
      enum: ['budget', 'budget_service', 'budget_person'],
      default: 'budget',
    },
    ...scope,
    ...paging,
  },
} as const;
