/**
 * Unbilled time (work in progress) -- the domain layer of `get_unbilled_time`,
 * also used by `get_budget_status` for its `unbilled_amount`.
 *
 * Pure functions. The base set is every time entry on a billable service that
 * is on no finalized invoice. Productive tells the three states apart by the
 * entry's `invoicing_status` (live, sandbox 2026-12-10): 1 = on no invoice,
 * 2 = on a draft invoice, 3 = on a finalized invoice. `invoiced` cannot be used
 * for this: it already turns true while the entry sits on a draft.
 *
 * Definitions: docs/finance-tools-spec.md. UNBILLED_DEFINITION_VERSION names the revision.
 */
import { byNameThenId, compareIds } from './finance-common.js';

export const UNBILLED_DEFINITION_VERSION = '1.0';

/** `invoicing_status` of a time entry, as measured live. */
export const INVOICING_STATUS = { NONE: 1, DRAFT: 2, FINALIZED: 3 } as const;

/** `billing_type_id` of a service: 1 fixed, 2 actuals (time and materials), 3 none, 4 percentage. */
export const BILLING_TYPE = { FIXED: 1, ACTUALS: 2, NONE: 3, PERCENTAGE: 4 } as const;

export type UnbilledFlag = 'no_price_on_service' | 'fixed_price_budget' | 'name_missing';
export type UnbilledGrouping = 'budget' | 'budget_service' | 'budget_person';

export interface EntryFacts {
  id: string;
  date: string;
  serviceId: string;
  personId: string | null;
  /** Tracked time (`time`). */
  minutes: number;
  /** Billable time (`billable_time`), which is what an invoice bills. */
  billableMinutes: number;
  approved: boolean;
  invoicingStatus: number;
}

export interface ServiceFacts {
  id: string;
  name: string;
  budgetId: string;
  billable: boolean;
  billingTypeId: number | null;
  /** Price per unit in cents; null when none is set. */
  priceCents: number | null;
  /** `unit_id`: 1 hour, 2 piece, 3 day. Only an hour price turns time into money. */
  unitId: number | null;
  /** Billable minutes tracked on the service so far (Productive's running total). */
  billableMinutesTotal: number;
}

/** `unit_id` of an hour-priced service. */
export const HOUR_UNIT = 1;

/** True when time on the service is billed at an hourly price: actuals, priced per hour. */
export function isHourPriced(service: ServiceFacts): boolean {
  return (
    service.billingTypeId === BILLING_TYPE.ACTUALS &&
    (service.unitId === HOUR_UNIT || service.unitId === null)
  );
}

export interface BudgetRef {
  id: string;
  name: string;
  organization: string;
  companyId: string;
  companyName: string;
  currency: string;
  nameMissing: boolean;
}

export interface UnbilledRow {
  budget_id: string;
  budget_name: string;
  organization: string;
  company_id: string;
  company_name: string;
  service_id: string | null;
  service_name: string | null;
  person_id: string | null;
  person_name: string | null;
  unbilled_h: number;
  unbilled_amount: number;
  on_draft_h: number;
  on_draft_amount: number;
  approved_h: number;
  unapproved_h: number;
  oldest_entry_date: string | null;
  currency: string;
  data_quality_flags: UnbilledFlag[];
}

export interface UnbilledInput {
  entries: EntryFacts[];
  services: Map<string, ServiceFacts>;
  budgets: Map<string, BudgetRef>;
  personNames: Map<string, string>;
  groupBy: UnbilledGrouping;
  dateFrom?: string;
  dateTo: string;
}

/** Value of an entry in cents at the service's hourly price, or null when the service has none. */
export function entryValueCents(entry: EntryFacts, service: ServiceFacts): number | null {
  // A piece or day price, a fixed price or a percentage says nothing about what an hour is worth.
  if (!isHourPriced(service)) return null;
  return ((service.priceCents ?? 0) * entry.billableMinutes) / 60;
}

/** True when the entry belongs to the base set: billable service, on no finalized invoice, in range. */
export function inBaseSet(
  entry: EntryFacts,
  service: ServiceFacts | undefined,
  dateTo: string,
  dateFrom?: string,
): service is ServiceFacts {
  if (!service?.billable) return false;
  if (entry.invoicingStatus === INVOICING_STATUS.FINALIZED) return false;
  if (entry.date > dateTo) return false;
  return !(dateFrom && entry.date < dateFrom);
}

interface Accumulator {
  budget: BudgetRef;
  service: ServiceFacts | null;
  personId: string | null;
  unbilledMinutes: number;
  unbilledCents: number;
  draftMinutes: number;
  draftCents: number;
  approvedMinutes: number;
  unapprovedMinutes: number;
  oldest: string | null;
  flags: Set<UnbilledFlag>;
}

function groupKey(groupBy: UnbilledGrouping, entry: EntryFacts, service: ServiceFacts): string {
  if (groupBy === 'budget_service') return `${service.budgetId}|s${service.id}`;
  if (groupBy === 'budget_person') return `${service.budgetId}|p${entry.personId ?? ''}`;
  return service.budgetId;
}

function fresh(
  budget: BudgetRef,
  service: ServiceFacts,
  entry: EntryFacts,
  groupBy: UnbilledGrouping,
): Accumulator {
  return {
    budget,
    service: groupBy === 'budget_service' ? service : null,
    personId: groupBy === 'budget_person' ? entry.personId : null,
    unbilledMinutes: 0,
    unbilledCents: 0,
    draftMinutes: 0,
    draftCents: 0,
    approvedMinutes: 0,
    unapprovedMinutes: 0,
    oldest: null,
    flags: new Set(budget.nameMissing ? ['name_missing'] : []),
  };
}

function add(acc: Accumulator, entry: EntryFacts, service: ServiceFacts): void {
  const value = entryValueCents(entry, service);
  if (value === null) acc.flags.add('fixed_price_budget');
  else if (!service.priceCents) acc.flags.add('no_price_on_service');

  if (entry.invoicingStatus === INVOICING_STATUS.DRAFT) {
    acc.draftMinutes += entry.billableMinutes;
    acc.draftCents += value ?? 0;
    return;
  }
  acc.unbilledMinutes += entry.billableMinutes;
  acc.unbilledCents += value ?? 0;
  if (entry.approved) acc.approvedMinutes += entry.billableMinutes;
  else acc.unapprovedMinutes += entry.billableMinutes;
  if (acc.oldest === null || entry.date < acc.oldest) acc.oldest = entry.date;
}

function toRow(acc: Accumulator, personNames: Map<string, string>): UnbilledRow {
  const personName =
    acc.personId === null ? null : (personNames.get(acc.personId) ?? `Person ${acc.personId}`);
  if (acc.personId !== null && !personNames.has(acc.personId)) acc.flags.add('name_missing');
  return {
    budget_id: acc.budget.id,
    budget_name: acc.budget.name,
    organization: acc.budget.organization,
    company_id: acc.budget.companyId,
    company_name: acc.budget.companyName,
    service_id: acc.service?.id ?? null,
    service_name: acc.service?.name ?? null,
    person_id: acc.personId,
    person_name: personName,
    unbilled_h: acc.unbilledMinutes / 60,
    unbilled_amount: Math.round(acc.unbilledCents) / 100,
    on_draft_h: acc.draftMinutes / 60,
    on_draft_amount: Math.round(acc.draftCents) / 100,
    approved_h: acc.approvedMinutes / 60,
    unapproved_h: acc.unapprovedMinutes / 60,
    oldest_entry_date: acc.oldest,
    currency: acc.budget.currency,
    data_quality_flags: [...acc.flags].sort(),
  };
}

function sortRows(rows: UnbilledRow[]): UnbilledRow[] {
  return rows.sort(
    (a, b) =>
      a.company_name.localeCompare(b.company_name, 'de') ||
      byNameThenId(
        { name: a.budget_name, id: a.budget_id },
        { name: b.budget_name, id: b.budget_id },
      ) ||
      (a.service_name ?? a.person_name ?? '').localeCompare(
        b.service_name ?? b.person_name ?? '',
        'de',
      ) ||
      compareIds(a.service_id ?? a.person_id ?? '', b.service_id ?? b.person_id ?? ''),
  );
}

/** Group the base set into rows, sorted by company, budget, then service or person. */
export function computeUnbilled(input: UnbilledInput): UnbilledRow[] {
  const groups = new Map<string, Accumulator>();
  for (const entry of input.entries) {
    const service = input.services.get(entry.serviceId);
    if (!inBaseSet(entry, service, input.dateTo, input.dateFrom)) continue;
    const budget = input.budgets.get(service.budgetId);
    if (!budget) continue;
    const key = groupKey(input.groupBy, entry, service);
    let acc = groups.get(key);
    if (!acc) {
      acc = fresh(budget, service, entry, input.groupBy);
      groups.set(key, acc);
    }
    add(acc, entry, service);
  }
  return sortRows([...groups.values()].map((acc) => toRow(acc, input.personNames)));
}

/** Unbilled value per budget id in cents (status 1 only), for get_budget_status. */
export function unbilledCentsByBudget(
  entries: EntryFacts[],
  services: Map<string, ServiceFacts>,
  dateTo: string,
): Map<string, number> {
  const totals = new Map<string, number>();
  for (const entry of entries) {
    const service = services.get(entry.serviceId);
    if (!inBaseSet(entry, service, dateTo)) continue;
    if (entry.invoicingStatus !== INVOICING_STATUS.NONE) continue;
    const value = entryValueCents(entry, service) ?? 0;
    totals.set(service.budgetId, (totals.get(service.budgetId) ?? 0) + value);
  }
  return totals;
}
