/**
 * `get_unbilled_time`: work in progress -- billable time on no finalized
 * invoice, per budget, budget and service, or budget and person.
 *
 * Three sweeps (budgets, their services, their time entries on no invoice or
 * a draft) and the grouping in src/api/unbilled.ts. Contract: ./finance-schema.ts.
 */
import { z } from 'zod';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { ProductiveAPIClient } from '../api/client.js';
import {
  computeUnbilled,
  INVOICING_STATUS,
  UNBILLED_DEFINITION_VERSION,
  type UnbilledRow,
} from '../api/unbilled.js';
import { rethrowToolError, type ToolResult } from './tool-helpers.js';
import {
  budgetAudience,
  fetchBudgets,
  fetchEntries,
  fetchServicesChunked,
  requireCaller,
  resolveSubsidiary,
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
import { unbilledInputSchema, unbilledOutputSchema } from './finance-schema.js';

const inputSchema = z.object({
  date_to: isoDate.optional(),
  date_from: isoDate.optional(),
  group_by: z.enum(['budget', 'budget_service', 'budget_person']).default('budget'),
  ...scopeFields,
  ...pagingFields,
});

type Input = z.infer<typeof inputSchema>;

/** Budgets in scope, their services and their entries on no invoice or a draft. */
async function gather(client: ProductiveAPIClient, params: Input, dateTo: string, caller: string) {
  const [audience, subsidiaryId] = await Promise.all([
    budgetAudience(client, caller),
    resolveSubsidiary(client, params.organization),
  ]);
  // Closed budgets included: time left unbilled on a closed budget is still money not asked for.
  const budgetRead = await fetchBudgets(client, {
    includeClosed: true,
    companyId: params.company_id,
    subsidiaryId,
    responsibleId: audience.responsibleId,
  });
  const ids = budgetRead.budgets.map((b) => b.facts.id);
  const [services, entries] = await Promise.all([
    fetchServicesChunked(client, ids),
    fetchEntries(client, ids, {
      after: params.date_from,
      before: dateTo,
      invoicingStatus: `${INVOICING_STATUS.NONE},${INVOICING_STATUS.DRAFT}`,
    }),
  ]);

  return { audience, budgetRead, services, entries };
}

/** Run the report. `now` is injectable so tests can pin "today". */
export async function getUnbilledTime(
  client: ProductiveAPIClient,
  args: unknown,
  config: FinanceToolConfig = {},
  now: Date = new Date(),
): Promise<FinanceResult<UnbilledRow>> {
  const params = inputSchema.parse(args ?? {});
  const dateTo = params.date_to ?? todayIn(config, now);
  if (params.date_from && params.date_from > dateTo) {
    throw new McpError(
      ErrorCode.InvalidParams,
      `date_from (${params.date_from}) is after date_to (${dateTo}).`,
    );
  }
  const caller = requireCaller('get_unbilled_time', config.PRODUCTIVE_USER_ID);
  const { audience, budgetRead, services, entries } = await gather(client, params, dateTo, caller);
  const rows = computeUnbilled({
    entries: entries.entries,
    services: services.services,
    budgets: new Map(budgetRead.budgets.map((b) => [b.ref.id, b.ref])),
    personNames: entries.names,
    groupBy: params.group_by,
    dateFrom: params.date_from,
    dateTo,
  });
  return envelope({
    definitionVersion: UNBILLED_DEFINITION_VERSION,
    asOf: dateTo,
    rows,
    currencies: rows.map((r) => r.currency),
    limit: params.limit,
    cursor: params.cursor,
    truncated: budgetRead.truncated || entries.truncated,
    warnings: [
      ...audience.warnings,
      ...budgetRead.warnings,
      ...services.warnings,
      ...entries.warnings,
    ],
    config,
    now,
  });
}

export async function getUnbilledTimeTool(
  client: ProductiveAPIClient,
  args: unknown,
  config?: FinanceToolConfig,
): Promise<ToolResult> {
  try {
    return structuredResult(await getUnbilledTime(client, args, config));
  } catch (error) {
    rethrowToolError(error);
  }
}

export const getUnbilledTimeDefinition = {
  name: 'get_unbilled_time',
  description:
    'Unbilled time (work in progress) as structured JSON: "what can we invoice?". One flat row per budget, per budget and service, or per budget and person. Base set: time entries dated up to date_to (and from date_from, if given) on services flagged billable, that are on no finalized invoice; entries already on a draft invoice are reported separately in on_draft_h/on_draft_amount and not in unbilled_h. Formulas: unbilled_h = sum of billable_time of entries on no invoice; unbilled_amount = unbilled_h x the service price, for services billed by actuals only -- fixed-price, percentage and unbilled services contribute 0 and set the flag fixed_price_budget; approved_h + unapproved_h = unbilled_h by approval state; oldest_entry_date = oldest entry on no invoice. Closed budgets are included. Hours and amounts are decimal numbers, unrounded except amounts to the Rappen. Read-only. Rights: callers whose Productive role holds budgets_view_all see every budget, everyone else only budgets they are responsible for.',
  inputSchema: unbilledInputSchema,
  outputSchema: unbilledOutputSchema,
  annotations: { title: 'Unbilled time', readOnlyHint: true, openWorldHint: true },
};
