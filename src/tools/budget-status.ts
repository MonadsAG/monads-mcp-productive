/**
 * `get_budget_status`: consumption, reach and alarm of every budget in one
 * call, as structured JSON.
 *
 * Sweeps: budgets, their services, their time entries since the start of the
 * burn window, their unbilled entries, finalized invoices up to the reference
 * date, and project bookings from the reference date on. The arithmetic is in
 * src/api/budget-status.ts. Contract: ./finance-schema.ts.
 */
import { z } from 'zod';
import type { ProductiveAPIClient } from '../api/client.js';
import type { ProductiveBooking, ProductiveInvoice, ProductivePerson } from '../api/types.js';
import { collectPages } from '../api/invoice-time-entries.js';
import { addDays, hasCents, indexIncluded, relationshipId } from '../api/finance-common.js';
import {
  BUDGET_DEFINITION_VERSION,
  compareBudgetRows,
  computeBudgetStatus,
  type BudgetActivity,
  type BudgetStatusRow,
} from '../api/budget-status.js';
import { INVOICING_STATUS, unbilledCentsByBudget, type ServiceFacts } from '../api/unbilled.js';
import { bookedMinutes, parseAvailabilities, type AvailabilitySlice } from '../api/capacity.js';
import { coerceBoolean, rethrowToolError, type ToolResult } from './tool-helpers.js';
import {
  budgetAudience,
  chunk,
  fetchBudgets,
  fetchEntries,
  fetchServicesChunked,
  MAX_SWEEP_PAGES,
  ofType,
  PAGE_SIZE,
  requireCaller,
  resolveSubsidiary,
  sweepWarnings,
  type FinanceWarning,
} from './finance-data.js';
import {
  envelope,
  isoDate,
  pagingFields,
  scopeFields,
  structuredResult,
  todayIn,
  type FinanceResult,
  type FinanceToolConfig,
} from './finance-tool-helpers.js';
import { budgetStatusInputSchema, budgetStatusOutputSchema } from './finance-schema.js';

/** Days of the planning horizon behind planned_h_next_4w. */
const PLANNING_DAYS = 28;

const inputSchema = z.object({
  as_of: isoDate.optional(),
  include_closed: coerceBoolean.optional().default(false),
  burn_window_weeks: z.coerce.number().int().min(1).max(52).default(4),
  budget_type: z.enum(['client', 'internal', 'all']).default('client'),
  ...scopeFields,
  ...pagingFields,
});

type Input = z.infer<typeof inputSchema>;

/** Net invoiced per budget: attributions of finalized invoices dated up to as_of. */
async function invoicedByBudget(
  client: ProductiveAPIClient,
  companyId: string | undefined,
  asOf: string,
): Promise<{ totals: Map<string, number>; truncated: boolean; warnings: FinanceWarning[] }> {
  const sweep = await collectPages<ProductiveInvoice>(
    (page) =>
      client.listFinalizedInvoices({
        company_id: companyId,
        invoiced_before: asOf,
        limit: PAGE_SIZE,
        page,
      }),
    MAX_SWEEP_PAGES,
    PAGE_SIZE,
  );
  const totals = new Map<string, number>();
  const invoiceIds = new Set(sweep.rows.map((r) => r.id));
  const seen = new Set<string>();
  for (const r of sweep.included) {
    if (r.type !== 'invoice_attributions' || seen.has(r.id)) continue;
    seen.add(r.id);
    const invoiceId = relationshipId(r.relationships, 'invoice');
    if (invoiceId && !invoiceIds.has(invoiceId)) continue;
    const budgetId = relationshipId(r.relationships, 'budget');
    if (!budgetId || !hasCents(r.attributes?.amount)) continue;
    totals.set(budgetId, (totals.get(budgetId) ?? 0) + Number(r.attributes.amount));
  }
  return { totals, truncated: sweep.truncated, warnings: sweepWarnings('invoice', sweep) };
}

interface Planning {
  minutes: Map<string, number>;
  latestEnd: Map<string, string>;
  truncated: boolean;
  warnings: FinanceWarning[];
}

/** Firm project bookings from as_of on: planned minutes in the horizon and the latest end per budget. */
async function planning(
  client: ProductiveAPIClient,
  budgetIds: string[],
  services: Map<string, ServiceFacts>,
  asOf: string,
): Promise<Planning> {
  const sweeps = await Promise.all(
    chunk(budgetIds).map((ids) =>
      collectPages<ProductiveBooking>(
        (page) =>
          client.listBookings({
            budget_id: ids.join(','),
            after: asOf,
            sort: 'started_on',
            limit: PAGE_SIZE,
            page,
          }),
        MAX_SWEEP_PAGES,
        PAGE_SIZE,
      ),
    ),
  );
  const bookings = sweeps
    .flatMap((s) => s.rows)
    .filter((b) => b.attributes.draft !== true && b.attributes.canceled !== true);
  const slices = await patterns(client, bookings);
  const horizonEnd = addDays(asOf, PLANNING_DAYS - 1);
  const minutes = new Map<string, number>();
  const latestEnd = new Map<string, string>();
  for (const booking of bookings) {
    const serviceId = relationshipId(booking.relationships, 'service');
    const budgetId = serviceId ? services.get(serviceId)?.budgetId : undefined;
    if (!budgetId) continue;
    const personId = relationshipId(booking.relationships, 'person') ?? '';
    const planned = bookedMinutes(booking, slices.get(personId) ?? [], asOf, horizonEnd);
    minutes.set(budgetId, (minutes.get(budgetId) ?? 0) + planned);
    const end = booking.attributes.ended_on;
    if (end && end > (latestEnd.get(budgetId) ?? '')) latestEnd.set(budgetId, end);
  }
  return {
    minutes,
    latestEnd,
    truncated: sweeps.some((s) => s.truncated),
    warnings: sweeps.flatMap((s) => sweepWarnings('booking', s)),
  };
}

/** Working patterns of the booked people, so bookings are prorated on their own calendar. */
async function patterns(
  client: ProductiveAPIClient,
  bookings: ProductiveBooking[],
): Promise<Map<string, AvailabilitySlice[]>> {
  const ids = [
    ...new Set(bookings.map((b) => relationshipId(b.relationships, 'person')).filter(Boolean)),
  ] as string[];
  const map = new Map<string, AvailabilitySlice[]>();
  if (ids.length === 0) return map;
  const people = await collectPages<ProductivePerson>(
    (page) => client.listEmployees({ ids, limit: PAGE_SIZE, page }),
    MAX_SWEEP_PAGES,
    PAGE_SIZE,
  );
  for (const p of people.rows) map.set(p.id, parseAvailabilities(p.attributes.availabilities));
  return map;
}

async function gather(client: ProductiveAPIClient, params: Input, asOf: string, caller: string) {
  const [audience, subsidiaryId] = await Promise.all([
    budgetAudience(client, caller),
    resolveSubsidiary(client, params.organization),
  ]);
  const read = await fetchBudgets(client, {
    includeClosed: params.include_closed,
    companyId: params.company_id,
    subsidiaryId,
    responsibleId: audience.responsibleId,
  });
  const budgets = ofType(read.budgets, params.budget_type);
  const ids = budgets.map((b) => b.facts.id);
  const windowStart = addDays(asOf, -7 * params.burn_window_weeks + 1);

  const services = await fetchServicesChunked(client, ids);
  const [recent, unbilled, invoiced, plan] = await Promise.all([
    fetchEntries(client, ids, { after: windowStart }),
    fetchEntries(client, ids, {
      before: asOf,
      invoicingStatus: `${INVOICING_STATUS.NONE},${INVOICING_STATUS.DRAFT}`,
    }),
    invoicedByBudget(client, params.company_id, asOf),
    planning(client, ids, services.services, asOf),
  ]);
  return { audience, read, budgets, windowStart, services, recent, unbilled, invoiced, plan };
}

type Gathered = Awaited<ReturnType<typeof gather>>;

/** One row per budget, sorted. */
function buildRows(g: Gathered, params: Input, asOf: string): BudgetStatusRow[] {
  const serviceList = [...g.services.services.values()];
  const unbilled = unbilledCentsByBudget(g.unbilled.entries, g.services.services, asOf);
  return g.budgets
    .map(({ facts }) => {
      const services = serviceList.filter((s) => s.budgetId === facts.id);
      const own = new Set(services.map((s) => s.id));
      const latestEnd = g.plan.latestEnd.get(facts.id);
      const activity: BudgetActivity = {
        services,
        recentEntries: g.recent.entries.filter((e) => own.has(e.serviceId)),
        invoicedCents: g.invoiced.totals.get(facts.id) ?? 0,
        unbilledCents: unbilled.get(facts.id) ?? 0,
        plannedMinutes: g.plan.minutes.get(facts.id) ?? 0,
        bookingsAfterEnd: Boolean(facts.endDate && latestEnd && latestEnd > facts.endDate),
      };
      return computeBudgetStatus(facts, activity, {
        asOf,
        windowStart: g.windowStart,
        windowWeeks: params.burn_window_weeks,
      });
    })
    .sort(compareBudgetRows);
}

/** Run the report. `now` is injectable so tests can pin "today". */
export async function getBudgetStatus(
  client: ProductiveAPIClient,
  args: unknown,
  config: FinanceToolConfig = {},
  now: Date = new Date(),
): Promise<FinanceResult<BudgetStatusRow>> {
  const params = inputSchema.parse(args ?? {});
  const asOf = params.as_of ?? todayIn(config, now);
  const caller = requireCaller('get_budget_status', config.PRODUCTIVE_USER_ID);
  const g = await gather(client, params, asOf, caller);

  const rows = buildRows(g, params, asOf);

  return envelope({
    definitionVersion: BUDGET_DEFINITION_VERSION,
    asOf,
    rows,
    currencies: g.budgets.map((b) => b.facts.currency),
    limit: params.limit,
    cursor: params.cursor,
    truncated:
      g.read.truncated ||
      g.recent.truncated ||
      g.unbilled.truncated ||
      g.invoiced.truncated ||
      g.plan.truncated,
    warnings: [
      ...g.audience.warnings,
      ...g.read.warnings,
      ...g.services.warnings,
      ...g.recent.warnings,
      ...g.unbilled.warnings,
      ...g.invoiced.warnings,
      ...g.plan.warnings,
    ],
    config,
    now,
  });
}

export async function getBudgetStatusTool(
  client: ProductiveAPIClient,
  args: unknown,
  config?: FinanceToolConfig,
): Promise<ToolResult> {
  try {
    return structuredResult(await getBudgetStatus(client, args, config));
  } catch (error) {
    rethrowToolError(error);
  }
}

export const getBudgetStatusDefinition = {
  name: 'get_budget_status',
  description:
    "Budget consumption, reach and alarm for every budget in one call, as structured JSON: one flat row per budget with cap, used, remaining, burn ratio, average weekly burn, forecast exhaustion date, invoiced and unbilled amounts, planned hours for the next 4 weeks, and data-quality flags. Base set: open budgets (include_closed adds closed ones) of client projects (budget_type: internal = Productive project type internal). Formulas: used_h / used_amount = Productive's tracked time and budget used, minus entries dated after as_of; basis = hours for a time-and-materials budget with an hour cap (or an hour cap only), else amount -- mixed budgets are measured in money; burn_ratio = used / cap on basis (null without a cap, flag no_cap); avg_weekly_burn = consumption in the burn_window_weeks before as_of / weeks; forecast_exhaustion_date = as_of + remaining / avg_weekly_burn (as_of when already exhausted, null when nothing is burnt); days_exhaustion_before_end = end_date - forecast; invoiced_amount = net of finalized invoices dated up to as_of; unbilled_amount as in get_unbilled_time; planned_h_next_4w = firm (non-tentative) project bookings in the 28 days from as_of. Figures are unrounded decimals. Read-only. Rights: callers whose Productive role holds budgets_view_all see every budget, everyone else only budgets they are responsible for.",
  inputSchema: budgetStatusInputSchema,
  outputSchema: budgetStatusOutputSchema,
  annotations: { title: 'Budget status', readOnlyHint: true, openWorldHint: true },
};
