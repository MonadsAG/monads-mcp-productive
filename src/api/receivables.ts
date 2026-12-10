/**
 * Receivables (open items, aging, days to payment) -- the domain layer of
 * `get_receivables`.
 *
 * Pure functions: everything is passed in, nothing is read or clocked here.
 * All money is handled in integer cents until the very end, so sums of many
 * invoices stay exact to the Rappen.
 *
 * Definitions: docs/finance-tools-spec.md. This file is binding;
 * RECEIVABLES_DEFINITION_VERSION names the revision.
 */
import { addDays, daysBetween } from './finance-common.js';

export const RECEIVABLES_DEFINITION_VERSION = '1.0';

export type PaymentStatus = 'unpaid' | 'partially_paid' | 'paid';
export type AgingBucket = 'not_due' | '1_30' | '31_60' | 'over_60';

export type ReceivableFlag =
  | 'no_payment_terms'
  | 'paid_without_payment_date'
  | 'amount_mismatch'
  | 'due_date_differs_from_terms'
  | 'written_off'
  | 'credit_note'
  | 'no_budget'
  | 'paid_before_invoice_date'
  | 'name_missing';

/** One payment object, as Productive keeps them. A write-off is a payment too. */
export interface PaymentFact {
  /** `paid_on`, or `written_off_on` for a write-off. */
  date: string | null;
  cents: number;
  writtenOff: boolean;
}

/** What the arithmetic needs to know about one finalized invoice. */
export interface InvoiceFacts {
  id: string;
  number: string;
  organization: string;
  companyId: string;
  companyName: string;
  budgets: { id: string; name: string }[];
  invoiceDate: string;
  paymentTermsDays: number | null;
  /** `pay_on` as Productive stores it. */
  payOn: string | null;
  currency: string;
  netCents: number;
  taxCents: number;
  grossCents: number;
  /** Gross amount already credited by credit notes. */
  creditedCents: number;
  creditNote: boolean;
  /** Productive's own running totals, for the consistency check only. */
  productivePaidCents: number;
  productiveWrittenOffCents: number;
  productivePaidOn: string | null;
  payments: PaymentFact[];
  /** A referenced name had to be filled in from the id. */
  nameMissing: boolean;
}

export interface ReceivableRow {
  invoice_id: string;
  invoice_number: string;
  organization: string;
  company_id: string;
  company_name: string;
  budget_ids: string[];
  budget_names: string[];
  invoice_date: string;
  payment_terms_days: number | null;
  due_date: string | null;
  currency: string;
  amount_net: number;
  amount_tax: number;
  amount_gross: number;
  amount_paid: number;
  amount_open: number;
  amount_open_net: number;
  payment_status: PaymentStatus;
  last_payment_date: string | null;
  days_overdue: number;
  aging_bucket: AgingBucket;
  days_to_payment: number | null;
  data_quality_flags: ReceivableFlag[];
}

/** The due date: Productive's own, else invoice date plus the payment terms. */
export function dueDate(facts: InvoiceFacts): string | null {
  if (facts.payOn) return facts.payOn;
  if (facts.paymentTermsDays === null) return null;
  return addDays(facts.invoiceDate, facts.paymentTermsDays);
}

/** Bucket of an overdue count. 0 days overdue (due today or later) is not due. */
export function agingBucket(daysOverdue: number): AgingBucket {
  if (daysOverdue <= 0) return 'not_due';
  if (daysOverdue <= 30) return '1_30';
  if (daysOverdue <= 60) return '31_60';
  return 'over_60';
}

/**
 * The payments to count. Productive normally keeps one payment object per
 * receipt; when an invoice reports a paid amount but has no such object, its
 * own `paid_on` stands in, so the invoice is not reported as open.
 */
function effectivePayments(facts: InvoiceFacts): { payments: PaymentFact[]; synthetic: boolean } {
  if (facts.payments.length > 0 || facts.productivePaidCents <= 0) {
    return { payments: facts.payments, synthetic: false };
  }
  return {
    payments: [
      { date: facts.productivePaidOn, cents: facts.productivePaidCents, writtenOff: false },
    ],
    synthetic: true,
  };
}

/** A payment without a date counts as made: it can only be one that Productive already holds. */
function countsBy(payment: PaymentFact, asOf: string): boolean {
  return payment.date === null || payment.date <= asOf;
}

function flagsFor(
  facts: InvoiceFacts,
  due: string | null,
  synthetic: boolean,
  undated: boolean,
): ReceivableFlag[] {
  const flags: ReceivableFlag[] = [];
  if (facts.paymentTermsDays === null) flags.push('no_payment_terms');
  if (undated || (synthetic && facts.productivePaidOn === null)) {
    flags.push('paid_without_payment_date');
  }
  const recorded = facts.payments.reduce((sum, p) => sum + p.cents, 0);
  const productive = facts.productivePaidCents + facts.productiveWrittenOffCents;
  if (facts.payments.length > 0 && recorded !== productive) flags.push('amount_mismatch');
  if (
    facts.payOn &&
    facts.paymentTermsDays !== null &&
    due !== addDays(facts.invoiceDate, facts.paymentTermsDays)
  ) {
    flags.push('due_date_differs_from_terms');
  }
  if (facts.payments.some((p) => p.writtenOff) || facts.productiveWrittenOffCents > 0) {
    flags.push('written_off');
  }
  if (facts.creditNote) flags.push('credit_note');
  if (facts.budgets.length === 0) flags.push('no_budget');
  if (facts.nameMissing) flags.push('name_missing');
  return flags;
}

function status(openCents: number, paidCents: number, grossCents: number): PaymentStatus {
  // A credit note carries a negative gross: it is settled once nothing is left to refund.
  const settled = grossCents >= 0 ? openCents <= 0 : openCents >= 0;
  if (settled) return 'paid';
  return paidCents !== 0 ? 'partially_paid' : 'unpaid';
}

interface Settlement {
  paidCents: number;
  openCents: number;
  status: PaymentStatus;
  lastPayment: string | null;
  synthetic: boolean;
  undated: boolean;
}

/** What was paid and written off by the reference date, and what that leaves open. */
function settle(facts: InvoiceFacts, asOf: string): Settlement {
  const { payments, synthetic } = effectivePayments(facts);
  const counted = payments.filter((p) => countsBy(p, asOf));
  const paidCents = counted.filter((p) => !p.writtenOff).reduce((s, p) => s + p.cents, 0);
  const writtenOffCents = counted.filter((p) => p.writtenOff).reduce((s, p) => s + p.cents, 0);
  const openCents = facts.grossCents - facts.creditedCents - paidCents - writtenOffCents;
  const paymentStatus = status(openCents, paidCents, facts.grossCents);
  const dates = counted
    .filter((p) => !p.writtenOff && p.date !== null)
    .map((p) => p.date as string)
    .sort();
  const lastPayment = dates.length > 0 ? dates[dates.length - 1] : null;
  return {
    paidCents,
    openCents,
    status: paymentStatus,
    lastPayment,
    synthetic,
    undated: paymentStatus === 'paid' && paidCents !== 0 && lastPayment === null,
  };
}

/** One row as of the given date. */
export function computeReceivable(facts: InvoiceFacts, asOf: string): ReceivableRow {
  const { paidCents, openCents, lastPayment, synthetic, undated, ...rest } = settle(facts, asOf);
  const paymentStatus = rest.status;
  const due = dueDate(facts);
  // Without terms an invoice is due at once (the statutory default), so it still ages.
  const effectiveDue = due ?? facts.invoiceDate;
  const daysOverdue = paymentStatus === 'paid' ? 0 : Math.max(0, daysBetween(effectiveDue, asOf));
  const daysToPayment =
    paymentStatus === 'paid' && lastPayment ? daysBetween(facts.invoiceDate, lastPayment) : null;
  const flags = flagsFor(facts, due, synthetic, undated);
  if (daysToPayment !== null && daysToPayment < 0) flags.push('paid_before_invoice_date');
  const openNetCents =
    facts.grossCents !== 0 ? (openCents * facts.netCents) / facts.grossCents : openCents;

  return {
    invoice_id: facts.id,
    invoice_number: facts.number,
    organization: facts.organization,
    company_id: facts.companyId,
    company_name: facts.companyName,
    budget_ids: facts.budgets.map((b) => b.id),
    budget_names: facts.budgets.map((b) => b.name),
    invoice_date: facts.invoiceDate,
    payment_terms_days: facts.paymentTermsDays,
    due_date: due,
    currency: facts.currency,
    amount_net: facts.netCents / 100,
    amount_tax: facts.taxCents / 100,
    amount_gross: facts.grossCents / 100,
    amount_paid: paidCents / 100,
    amount_open: openCents / 100,
    amount_open_net: openNetCents / 100,
    payment_status: paymentStatus,
    last_payment_date: lastPayment,
    days_overdue: daysOverdue,
    aging_bucket: agingBucket(daysOverdue),
    days_to_payment: daysToPayment,
    data_quality_flags: flags,
  };
}

export interface ReceivableSelection {
  asOf: string;
  status: 'open' | 'paid' | 'all';
  paidFrom?: string;
}

/** True when the row belongs in the answer for the requested status. */
export function selectReceivable(row: ReceivableRow, sel: ReceivableSelection): boolean {
  if (row.invoice_date > sel.asOf) return false;
  const paid = row.payment_status === 'paid';
  if (sel.status === 'open' && paid) return false;
  if (sel.status === 'paid' && !paid) return false;
  if (paid && sel.paidFrom) {
    // Paid without a known date cannot be placed in the window: keep it out of DSO samples.
    return row.last_payment_date !== null && row.last_payment_date >= sel.paidFrom;
  }
  return true;
}

/** Deterministic order: invoice date, then number, then id. */
export function compareReceivables(a: ReceivableRow, b: ReceivableRow): number {
  return (
    a.invoice_date.localeCompare(b.invoice_date) ||
    a.invoice_number.localeCompare(b.invoice_number) ||
    a.invoice_id.localeCompare(b.invoice_id)
  );
}
