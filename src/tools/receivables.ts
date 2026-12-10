/**
 * `get_receivables`: open items with due date and aging, plus paid invoices
 * for days sales outstanding, as structured JSON.
 *
 * Two sweeps -- finalized invoices (with company, subsidiary and billed
 * budgets sideloaded) and payment objects -- and the arithmetic in
 * src/api/receivables.ts. Contract: ./finance-schema.ts.
 */
import { z } from 'zod';
import type { ProductiveAPIClient } from '../api/client.js';
import type { ProductiveIncludedResource, ProductiveInvoice } from '../api/types.js';
import { collectPages } from '../api/invoice-time-entries.js';
import {
  displayName,
  hasCents,
  indexIncluded,
  isoDateOf,
  relationshipId,
} from '../api/finance-common.js';
import {
  compareReceivables,
  computeReceivable,
  RECEIVABLES_DEFINITION_VERSION,
  selectReceivable,
  type InvoiceFacts,
  type PaymentFact,
  type ReceivableRow,
} from '../api/receivables.js';
import { rethrowToolError, type ToolResult } from './tool-helpers.js';
import {
  MAX_SWEEP_PAGES,
  PAGE_SIZE,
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
import { receivablesInputSchema, receivablesOutputSchema } from './finance-schema.js';

/** `invoice_type_id` of a credit note. */
const CREDIT_NOTE_TYPE = 2;

const inputSchema = z.object({
  as_of: isoDate.optional(),
  status: z.enum(['open', 'paid', 'all']).default('open'),
  paid_from: isoDate.optional(),
  ...scopeFields,
  ...pagingFields,
});

function cents(value: unknown): number {
  return hasCents(value) ? Math.round(Number(value)) : 0;
}

function toPayment(payment: ProductiveIncludedResource): PaymentFact {
  const a = payment.attributes ?? {};
  const writtenOff = isoDateOf(a.written_off_on);
  return {
    date: writtenOff ?? isoDateOf(a.paid_on),
    cents: cents(a.amount),
    writtenOff: writtenOff !== null,
  };
}

function paymentsByInvoice(payments: ProductiveIncludedResource[]): Map<string, PaymentFact[]> {
  const map = new Map<string, PaymentFact[]>();
  for (const p of payments) {
    const invoiceId = relationshipId(p.relationships, 'invoice');
    if (!invoiceId) continue;
    const list = map.get(invoiceId) ?? [];
    list.push(toPayment(p));
    map.set(invoiceId, list);
  }
  return map;
}

/** The budgets an invoice bills, from its sideloaded attributions, in id order. */
function billedBudgets(
  invoice: ProductiveInvoice,
  index: Map<string, ProductiveIncludedResource>,
): { budgets: { id: string; name: string }[]; missing: boolean } {
  const refs = (
    invoice.relationships?.invoice_attributions as { data?: { id: string }[] } | undefined
  )?.data;
  const ids = new Set<string>();
  for (const ref of refs ?? []) {
    const attribution = index.get(`invoice_attributions:${ref.id}`);
    const budgetId = relationshipId(attribution?.relationships, 'budget');
    if (budgetId) ids.add(budgetId);
  }
  let missing = false;
  const budgets = [...ids]
    .sort((a, b) => Number(a) - Number(b))
    .map((id) => {
      const n = displayName(index.get(`deals:${id}`), 'Budget', id);
      missing ||= n.missing;
      return { id, name: n.name };
    });
  return { budgets, missing };
}

function toFacts(
  invoice: ProductiveInvoice,
  index: Map<string, ProductiveIncludedResource>,
  payments: PaymentFact[],
): InvoiceFacts {
  const a = invoice.attributes as Record<string, unknown>;
  const rel = invoice.relationships as Record<string, unknown> | undefined;
  const companyId = relationshipId(rel, 'company') ?? '';
  const subsidiaryId = relationshipId(rel, 'subsidiary');
  const company = displayName(index.get(`companies:${companyId}`), 'Company', companyId);
  const organization = subsidiaryId
    ? displayName(index.get(`subsidiaries:${subsidiaryId}`), 'Organization', subsidiaryId)
    : { name: 'unknown', missing: true };
  const { budgets, missing } = billedBudgets(invoice, index);
  const number = typeof a.number === 'string' && a.number !== '' ? a.number : null;
  // payment_terms_days is only filled for some invoices; payment_terms carries the same days.
  const terms = [a.payment_terms_days, a.payment_terms].find(
    (v): v is number => typeof v === 'number' && Number.isFinite(v),
  );
  const gross = cents(a.amount_with_tax);
  return {
    id: invoice.id,
    number: number ?? `Invoice ${invoice.id}`,
    organization: organization.name,
    companyId,
    companyName: company.name,
    budgets,
    invoiceDate: isoDateOf(a.invoiced_on) ?? isoDateOf(a.finalized_on) ?? '',
    paymentTermsDays: terms ?? null,
    payOn: isoDateOf(a.pay_on),
    currency: typeof a.currency === 'string' ? a.currency : 'CHF',
    netCents: cents(a.amount),
    taxCents: cents(a.amount_tax),
    grossCents: gross,
    creditedCents: cents(a.amount_credited_with_tax),
    creditNote: a.invoice_type_id === CREDIT_NOTE_TYPE || gross < 0,
    productivePaidCents: cents(a.amount_paid),
    productiveWrittenOffCents: cents(a.amount_written_off),
    productivePaidOn: isoDateOf(a.paid_on),
    payments,
    nameMissing: company.missing || organization.missing || missing || number === null,
  };
}

async function gather(
  client: ProductiveAPIClient,
  params: z.infer<typeof inputSchema>,
  asOf: string,
  callerId: string | undefined,
): Promise<{ facts: InvoiceFacts[]; truncated: boolean; warnings: FinanceWarning[] }> {
  const subsidiaryId = await resolveSubsidiary(client, params.organization);
  const [invoices, payments, fullView] = await Promise.all([
    collectPages<ProductiveInvoice>(
      (page) =>
        client.listFinalizedInvoices({
          company_id: params.company_id,
          subsidiary_id: subsidiaryId,
          invoiced_before: asOf,
          limit: PAGE_SIZE,
          page,
        }),
      MAX_SWEEP_PAGES,
      PAGE_SIZE,
    ),
    collectPages<ProductiveIncludedResource>(
      (page) => client.listPayments({ company_id: params.company_id, limit: PAGE_SIZE, page }),
      MAX_SWEEP_PAGES,
      PAGE_SIZE,
    ),
    callerId ? client.personHasPermissions(callerId, ['invoices_view_all']) : null,
  ]);
  const index = indexIncluded(invoices.included);
  const byInvoice = paymentsByInvoice(payments.rows);
  const warnings: FinanceWarning[] = [
    ...sweepWarnings('invoice', invoices),
    ...sweepWarnings('payment', payments),
  ];
  if (fullView === false) {
    warnings.push({
      code: 'restricted_view',
      message:
        "The caller's Productive role lacks invoices_view_all: only the invoices it may see are reported, so totals are partial.",
    });
  }
  return {
    facts: invoices.rows.map((inv) => toFacts(inv, index, byInvoice.get(inv.id) ?? [])),
    truncated: invoices.truncated || payments.truncated,
    warnings,
  };
}

/** Run the report. `now` is injectable so tests can pin "today". */
export async function getReceivables(
  client: ProductiveAPIClient,
  args: unknown,
  config: FinanceToolConfig = {},
  now: Date = new Date(),
): Promise<FinanceResult<ReceivableRow>> {
  const params = inputSchema.parse(args ?? {});
  const asOf = params.as_of ?? todayIn(config, now);
  const { facts, truncated, warnings } = await gather(
    client,
    params,
    asOf,
    config.PRODUCTIVE_USER_ID,
  );
  const rows = facts
    .map((f) => computeReceivable(f, asOf))
    .filter((row) =>
      selectReceivable(row, { asOf, status: params.status, paidFrom: params.paid_from }),
    )
    .sort(compareReceivables);
  return envelope({
    definitionVersion: RECEIVABLES_DEFINITION_VERSION,
    asOf,
    rows,
    currencies: rows.map((r) => r.currency),
    limit: params.limit,
    cursor: params.cursor,
    truncated,
    warnings,
    config,
    now,
  });
}

export async function getReceivablesTool(
  client: ProductiveAPIClient,
  args: unknown,
  config?: FinanceToolConfig,
): Promise<ToolResult> {
  try {
    return structuredResult(await getReceivables(client, args, config));
  } catch (error) {
    rethrowToolError(error);
  }
}

export const getReceivablesDefinition = {
  name: 'get_receivables',
  description:
    "Receivables as structured JSON, one flat row per finalized invoice (drafts never): due date, open amount gross and net, payment status, days overdue and aging bucket (not_due, 1_30, 31_60, over_60) as of a reference date, plus days to payment for paid invoices (DSO). Formulas: due_date = Productive's due date, else invoice date + payment terms; amount_open = gross - credited - payments and write-offs dated up to as_of; amount_open_net = amount_open x net / gross; days_overdue = as_of - due_date, at least 0 (an invoice without terms is due on its invoice date); days_to_payment = last payment date - invoice date. Base set: finalized invoices dated up to as_of; status=open keeps unpaid and partially paid, status=paid with paid_from keeps invoices paid in that window. Amounts are decimal numbers, unrounded; nothing is left out for data-quality reasons, data_quality_flags says what is odd. Read-only. Rights: only invoices the caller may see in Productive (a warning says when the role lacks invoices_view_all).",
  inputSchema: receivablesInputSchema,
  outputSchema: receivablesOutputSchema,
  annotations: { title: 'Receivables', readOnlyHint: true, openWorldHint: true },
};
