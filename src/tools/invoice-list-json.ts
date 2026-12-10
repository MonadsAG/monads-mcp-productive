/**
 * The JSON shape of `list_invoices`: one flat row per invoice with due date,
 * net amount and payment date, for the receivables cockpit until it reads
 * `get_receivables`. The text format stays available via `format: "text"`.
 */
import type { ProductiveIncludedResource, ProductiveInvoice } from '../api/types.js';
import { centsToAmount, isoDateOf, relationshipId } from '../api/finance-common.js';

export interface InvoiceListRow {
  invoice_id: string;
  invoice_number: string | null;
  company_id: string | null;
  company_name: string | null;
  invoice_date: string | null;
  due_date: string | null;
  payment_date: string | null;
  currency: string | null;
  amount_net: number;
  amount_tax: number;
  amount_gross: number;
  amount_paid: number;
  amount_open: number;
  state: 'draft' | 'finalized';
  payment_status: 'unpaid' | 'partially_paid' | 'paid';
}

function paymentStatus(paid: number, open: number): InvoiceListRow['payment_status'] {
  if (open <= 0 && paid > 0) return 'paid';
  if (paid > 0) return 'partially_paid';
  return 'unpaid';
}

export function invoiceListRow(
  invoice: ProductiveInvoice,
  included: ProductiveIncludedResource[] = [],
): InvoiceListRow {
  const a = invoice.attributes as Record<string, unknown>;
  const companyId = relationshipId(invoice.relationships as Record<string, unknown>, 'company');
  const company = included.find((r) => r.type === 'companies' && r.id === companyId);
  const paid = centsToAmount(a.amount_paid);
  const open = centsToAmount(a.amount_unpaid);
  return {
    invoice_id: invoice.id,
    invoice_number: typeof a.number === 'string' ? a.number : null,
    company_id: companyId,
    company_name: typeof company?.attributes?.name === 'string' ? company.attributes.name : null,
    invoice_date: isoDateOf(a.invoiced_on),
    due_date: isoDateOf(a.pay_on),
    payment_date: isoDateOf(a.paid_on),
    currency: typeof a.currency === 'string' ? a.currency : null,
    amount_net: centsToAmount(a.amount),
    amount_tax: centsToAmount(a.amount_tax),
    amount_gross: centsToAmount(a.amount_with_tax),
    amount_paid: paid,
    amount_open: open,
    state: a.finalized_at || a.finalized_on ? 'finalized' : 'draft',
    payment_status: paymentStatus(paid, open),
  };
}
