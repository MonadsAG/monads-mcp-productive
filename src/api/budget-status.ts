/**
 * Budget consumption, reach and alarm -- the domain layer of `get_budget_status`.
 *
 * Pure functions. Consumption starts from Productive's own running totals on
 * the budget (`worked_time`, `budget_used`), which is what the Productive UI
 * shows, and takes off what was tracked after the reference date. That keeps
 * a reference date of today exact to the Rappen and needs only the entries
 * after the reference date, not a budget's whole history.
 *
 * Definitions: docs/finance-tools-spec.md. BUDGET_DEFINITION_VERSION names the revision.
 */
import { addDays, byNameThenId, daysBetween } from './finance-common.js';
import {
  BILLING_TYPE,
  entryValueCents,
  isHourPriced,
  type EntryFacts,
  type ServiceFacts,
} from './unbilled.js';

export const BUDGET_DEFINITION_VERSION = '1.0';

export type BillingModel = 'time_and_materials' | 'fixed_price' | 'mixed' | 'none';
export type Basis = 'hours' | 'amount';
export type BudgetFlag =
  | 'no_cap'
  | 'no_end_date'
  | 'bookings_after_end'
  | 'service_without_billable_flag'
  | 'ended_but_open'
  | 'no_project'
  | 'not_hour_based'
  | 'name_missing';

export interface BudgetFacts {
  id: string;
  name: string;
  organization: string;
  companyId: string;
  companyName: string;
  projectId: string | null;
  projectName: string | null;
  responsibleId: string | null;
  responsibleName: string | null;
  internal: boolean;
  open: boolean;
  startDate: string | null;
  endDate: string | null;
  currency: string;
  /** `budget_total` in cents; 0 or missing means no amount cap. */
  capCents: number | null;
  /** `budgeted_time` in minutes; 0 or missing means no hour cap. */
  capMinutes: number | null;
  /** Productive's running total of all time tracked on the budget so far. */
  workedMinutes: number;
  nameMissing: boolean;
}

/** Everything one budget brings besides its own attributes. */
export interface BudgetActivity {
  services: ServiceFacts[];
  /** Entries tracked on or after the start of the burn window, later ones included. */
  recentEntries: EntryFacts[];
  invoicedCents: number;
  unbilledCents: number;
  plannedMinutes: number;
  bookingsAfterEnd: boolean;
}

export interface BudgetStatusSettings {
  asOf: string;
  windowStart: string;
  windowWeeks: number;
}

export interface BudgetStatusRow {
  budget_id: string;
  budget_name: string;
  organization: string;
  company_id: string;
  company_name: string;
  project_id: string | null;
  project_name: string | null;
  responsible_id: string | null;
  responsible_name: string | null;
  billing_model: BillingModel;
  basis: Basis;
  start_date: string | null;
  end_date: string | null;
  cap_h: number | null;
  cap_amount: number | null;
  used_h: number;
  used_amount: number;
  remaining_h: number | null;
  remaining_amount: number | null;
  burn_ratio: number | null;
  avg_weekly_burn: number | null;
  forecast_exhaustion_date: string | null;
  days_exhaustion_before_end: number | null;
  invoiced_amount: number;
  unbilled_amount: number;
  planned_h_next_4w: number;
  data_quality_flags: BudgetFlag[];
}

/** The billing model from the billing types of the budget's billable services. */
export function billingModel(services: ServiceFacts[]): BillingModel {
  const types = new Set(
    services
      .filter((s) => s.billable && s.billingTypeId !== BILLING_TYPE.NONE)
      .map((s) => (s.billingTypeId === BILLING_TYPE.ACTUALS ? 'tm' : 'fixed')),
  );
  if (types.size === 0) return 'none';
  if (types.size === 2) return 'mixed';
  return types.has('tm') ? 'time_and_materials' : 'fixed_price';
}

/**
 * The cap the ratios are measured against. Productive keeps a budget's cap as
 * an amount; only a pure time-and-materials budget that has an hour cap is
 * measured in hours, and only an hour cap without an amount forces hours.
 * A mixed budget is measured in money: its fixed parts have no hours.
 */
export function basisOf(
  model: BillingModel,
  capCents: number | null,
  capMinutes: number | null,
): Basis {
  if (capMinutes !== null && (capCents === null || model === 'time_and_materials')) return 'hours';
  return 'amount';
}

function positive(value: number | null): number | null {
  return value !== null && value > 0 ? value : null;
}

function sumAfter(entries: EntryFacts[], asOf: string, pick: (e: EntryFacts) => number): number {
  return entries.filter((e) => e.date > asOf).reduce((s, e) => s + pick(e), 0);
}

function valueOf(entry: EntryFacts, services: Map<string, ServiceFacts>): number {
  const service = services.get(entry.serviceId);
  if (!service?.billable) return 0;
  return entryValueCents(entry, service) ?? 0;
}

/** Days until the remaining cap is gone at the average weekly rate; null when it never is. */
export function exhaustionDate(
  remaining: number | null,
  weeklyBurn: number | null,
  asOf: string,
): string | null {
  if (remaining === null) return null;
  if (remaining <= 0) return asOf;
  if (weeklyBurn === null || weeklyBurn <= 0) return null;
  return addDays(asOf, Math.ceil((remaining / weeklyBurn) * 7));
}

/** Billable services whose value cannot be read off the time tracked on them. */
export function hasNonHourValue(services: ServiceFacts[]): boolean {
  return services.some(
    (s) => s.billable && s.billingTypeId !== BILLING_TYPE.NONE && !isHourPriced(s),
  );
}

/**
 * Value consumed so far in cents: billable time x hourly price, from the
 * services' running totals. Productive counts only approved time into those
 * totals (live: 70110 of 73410 billable minutes on one service, exactly the
 * approved share), so this equals the budget used the Productive UI shows.
 */
function usedValueCents(services: ServiceFacts[]): number {
  return services
    .filter((s) => s.billable && isHourPriced(s))
    .reduce((sum, s) => sum + ((s.priceCents ?? 0) * s.billableMinutesTotal) / 60, 0);
}

function flagsFor(
  facts: BudgetFacts,
  activity: BudgetActivity,
  asOf: string,
  capped: boolean,
): BudgetFlag[] {
  const flags: BudgetFlag[] = [];
  if (!capped) flags.push('no_cap');
  if (facts.endDate === null) flags.push('no_end_date');
  if (activity.bookingsAfterEnd) flags.push('bookings_after_end');
  if (!facts.internal && activity.services.some((s) => !s.billable)) {
    flags.push('service_without_billable_flag');
  }
  if (facts.open && facts.endDate !== null && facts.endDate < asOf) flags.push('ended_but_open');
  if (facts.projectId === null) flags.push('no_project');
  if (hasNonHourValue(activity.services)) flags.push('not_hour_based');
  if (facts.nameMissing) flags.push('name_missing');
  return flags;
}

interface Measures {
  model: BillingModel;
  basis: Basis;
  capCents: number | null;
  capMinutes: number | null;
  usedMinutes: number;
  usedCents: number;
  remainingMinutes: number | null;
  remainingCents: number | null;
  /** On basis: cap, used and weekly burn, in minutes or cents. */
  cap: number | null;
  used: number;
  weekly: number;
  forecast: string | null;
  indeterminate: boolean;
}

/** Average weekly burn over the window, in minutes and in cents (all tracked time: the pace). */
function weeklyBurn(
  entries: EntryFacts[],
  services: Map<string, ServiceFacts>,
  settings: BudgetStatusSettings,
): { weeklyMinutes: number; weeklyCents: number } {
  const inWindow = entries.filter((e) => e.date >= settings.windowStart && e.date <= settings.asOf);
  return {
    weeklyMinutes: inWindow.reduce((s, e) => s + e.minutes, 0) / settings.windowWeeks,
    weeklyCents: inWindow.reduce((s, e) => s + valueOf(e, services), 0) / settings.windowWeeks,
  };
}

/** Caps, consumption, burn and forecast in minutes and cents. */
function measure(
  facts: BudgetFacts,
  activity: BudgetActivity,
  settings: BudgetStatusSettings,
): Measures {
  const { asOf } = settings;
  const services = new Map(activity.services.map((s) => [s.id, s]));
  const capCents = positive(facts.capCents);
  const capMinutes = positive(facts.capMinutes);
  const model = billingModel(activity.services);
  const basis = basisOf(model, capCents, capMinutes);

  const usedMinutes =
    facts.workedMinutes - sumAfter(activity.recentEntries, asOf, (e) => e.minutes);
  const usedCents =
    usedValueCents(activity.services) -
    // Productive counts only approved billable time into budget used, so only approved entries come off.
    sumAfter(activity.recentEntries, asOf, (e) => (e.approved ? valueOf(e, services) : 0));
  // A fixed-price budget measured in money has no hour-based consumption to set against its cap.
  const indeterminate = basis === 'amount' && model === 'fixed_price';

  const { weeklyMinutes, weeklyCents } = weeklyBurn(activity.recentEntries, services, settings);

  const remainingMinutes = capMinutes === null ? null : capMinutes - usedMinutes;
  const remainingCents = capCents === null || indeterminate ? null : capCents - usedCents;
  const [cap, used, remaining, weekly] =
    basis === 'hours'
      ? [capMinutes, usedMinutes, remainingMinutes, weeklyMinutes]
      : [capCents, usedCents, remainingCents, weeklyCents];
  const forecast = indeterminate ? null : exhaustionDate(remaining, weekly, asOf);

  return {
    model,
    basis,
    capCents,
    capMinutes,
    usedMinutes,
    usedCents,
    remainingMinutes,
    remainingCents,
    cap,
    used,
    weekly,
    forecast,
    indeterminate,
  };
}

/** One row as of the settings' reference date. */
export function computeBudgetStatus(
  facts: BudgetFacts,
  activity: BudgetActivity,
  settings: BudgetStatusSettings,
): BudgetStatusRow {
  const m = measure(facts, activity, settings);
  const { model, basis, capCents, capMinutes, usedMinutes, usedCents } = m;
  const { remainingMinutes, remainingCents, cap, used, weekly, forecast, indeterminate } = m;
  return {
    budget_id: facts.id,
    budget_name: facts.name,
    organization: facts.organization,
    company_id: facts.companyId,
    company_name: facts.companyName,
    project_id: facts.projectId,
    project_name: facts.projectName,
    responsible_id: facts.responsibleId,
    responsible_name: facts.responsibleName,
    billing_model: model,
    basis,
    start_date: facts.startDate,
    end_date: facts.endDate,
    cap_h: capMinutes === null ? null : capMinutes / 60,
    cap_amount: capCents === null ? null : capCents / 100,
    used_h: usedMinutes / 60,
    used_amount: usedCents / 100,
    remaining_h: remainingMinutes === null ? null : remainingMinutes / 60,
    remaining_amount: remainingCents === null ? null : remainingCents / 100,
    burn_ratio: cap === null || indeterminate ? null : used / cap,
    avg_weekly_burn: indeterminate ? null : basis === 'hours' ? weekly / 60 : weekly / 100,
    forecast_exhaustion_date: forecast,
    days_exhaustion_before_end:
      forecast !== null && facts.endDate !== null ? daysBetween(forecast, facts.endDate) : null,
    invoiced_amount: activity.invoicedCents / 100,
    unbilled_amount: Math.round(activity.unbilledCents) / 100,
    planned_h_next_4w: activity.plannedMinutes / 60,
    data_quality_flags: flagsFor(facts, activity, settings.asOf, cap !== null),
  };
}

/** Deterministic order: company, then budget name, then id. */
export function compareBudgetRows(a: BudgetStatusRow, b: BudgetStatusRow): number {
  return (
    a.company_name.localeCompare(b.company_name, 'de') ||
    byNameThenId({ name: a.budget_name, id: a.budget_id }, { name: b.budget_name, id: b.budget_id })
  );
}
