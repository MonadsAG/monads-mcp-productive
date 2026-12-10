/**
 * Entitlements (time-off allowances): query building and the arithmetic around
 * them, kept free of API calls so it is unit-testable without mocks.
 *
 * Live findings this relies on (sandbox, 2026-12-10, journal section 15):
 * - `filter[person_id]` (also comma-separated), `filter[event_id]` and
 *   `filter[date]` really filter; `filter[date]=X` returns exactly the
 *   entitlements whose period contains X.
 * - `allocated`/`used`/`pending` are decimal strings; `used` includes `pending`.
 * - Days-limited types take whole and half days only ("must be full or half-day
 *   only"), and `allocated` can never drop below `used` ("must be >= used").
 * - The API accepts overlapping entitlements and entitlements for unlimited
 *   types without complaint, so both checks have to happen here.
 */
import type {
  ProductiveEntitlement,
  ProductiveEvent,
  ProductiveIncludedResource,
} from './types.js';

export const ENTITLEMENT_INCLUDE = 'event,person';

export interface EntitlementFilterParams {
  /** One id or a comma-separated list. */
  person_id?: string;
  event_id?: string;
  /** Only entitlements whose period contains this date (YYYY-MM-DD). */
  date?: string;
  limit?: number;
  page?: number;
}

export function buildEntitlementQuery(params: EntitlementFilterParams = {}): string {
  const q = new URLSearchParams();
  q.append('include', ENTITLEMENT_INCLUDE);
  if (params.person_id) q.append('filter[person_id]', params.person_id);
  if (params.event_id) q.append('filter[event_id]', params.event_id);
  if (params.date) q.append('filter[date]', params.date);
  // A fixed sort keeps page boundaries stable (sort keys: sort_entitlement).
  q.append('sort', 'start_date');
  q.append('page[size]', String(params.limit ?? 200));
  if (params.page) q.append('page[number]', String(params.page));
  return q.toString();
}

export type EntitlementUnit = 'days' | 'minutes' | 'unlimited';

/** 2 = limited by days, 3 = limited by hours (values in minutes), 4 = unlimited. */
export function entitlementUnit(event: Pick<ProductiveEvent, 'attributes'>): EntitlementUnit {
  switch (event.attributes.limitation_type_id) {
    case 2:
      return 'days';
    case 3:
      return 'minutes';
    default:
      return 'unlimited';
  }
}

/** Decimal string from the API to a number; a missing or unreadable value is 0. */
export function parseAmount(value: string | number | null | undefined): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value !== 'string' || value.trim() === '') return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export interface EntitlementBalance {
  allocated: number;
  used: number;
  pending: number;
  remaining: number;
}

export function balanceOf(ent: Pick<ProductiveEntitlement, 'attributes'>): EntitlementBalance {
  const allocated = parseAmount(ent.attributes.allocated);
  const used = parseAmount(ent.attributes.used);
  const pending = parseAmount(ent.attributes.pending);
  return { allocated, used, pending, remaining: allocated - used };
}

export function formatAmount(value: number, unit: EntitlementUnit): string {
  if (unit === 'minutes') {
    const sign = value < 0 ? '-' : '';
    const abs = Math.round(Math.abs(value));
    const h = Math.floor(abs / 60);
    const m = abs % 60;
    return `${sign}${h}h${m ? ` ${m}m` : ''}`;
  }
  const rounded = Math.round(value * 100) / 100;
  return `${rounded} ${Math.abs(rounded) === 1 ? 'day' : 'days'}`;
}

/**
 * The amount as the API stores it. Callers give days for days-limited types and
 * hours for hours-limited ones; the latter are stored in minutes.
 */
export function toStoredAmount(input: number, unit: EntitlementUnit): number {
  return unit === 'minutes' ? Math.round(input * 60) : input;
}

/**
 * Work out the new `allocated` from either an absolute value or a delta, and
 * refuse what the API would refuse -- with a message that says what to do.
 * Inputs are in days or hours (see toStoredAmount); the result is stored units.
 */
export function resolveNewAllocated(
  current: EntitlementBalance,
  change: { allocated?: number; adjust_by?: number },
  unit: EntitlementUnit,
): number {
  const hasAbsolute = change.allocated !== undefined;
  const hasDelta = change.adjust_by !== undefined;
  if (hasAbsolute === hasDelta) {
    throw new Error('Pass exactly one of "allocated" (new total) or "adjust_by" (change).');
  }

  const next = hasAbsolute
    ? toStoredAmount(change.allocated as number, unit)
    : current.allocated + toStoredAmount(change.adjust_by as number, unit);

  validateAllocated(next, unit, current.used);
  return next;
}

export function validateAllocated(value: number, unit: EntitlementUnit, used = 0): void {
  if (unit === 'unlimited') {
    throw new Error('This absence type is unlimited and has no allowance to set.');
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new Error('The allowance cannot be negative.');
  }
  if (unit === 'days' && !Number.isInteger(value * 2)) {
    throw new Error(`Days can only be whole or half days, got ${value}.`);
  }
  if (value < used) {
    throw new Error(
      `The allowance cannot go below what is already taken (${formatAmount(used, unit)}, approved and pending bookings together). ` +
        `Lowest possible value: ${formatAmount(used, unit)}.`,
    );
  }
}

/** Two inclusive ISO date ranges overlap. */
export function periodsOverlap(
  a: { start: string; end: string },
  b: { start: string; end: string },
): boolean {
  return a.start <= b.end && b.start <= a.end;
}

/**
 * Among several entitlements covering one date, the one Productive draws from
 * first: the one that ends first (spec, entitlements.yaml).
 */
export function pickCovering(
  entitlements: ProductiveEntitlement[],
  date: string,
): ProductiveEntitlement[] {
  return entitlements
    .filter((e) => {
      const { start_date: s, end_date: t } = e.attributes;
      return !!s && !!t && s <= date && date <= t;
    })
    .sort((a, b) => (a.attributes.end_date ?? '').localeCompare(b.attributes.end_date ?? ''));
}

export function entitlementEventId(ent: ProductiveEntitlement): string | undefined {
  return ent.relationships?.event?.data?.id;
}

export function entitlementPersonId(ent: ProductiveEntitlement): string | undefined {
  return ent.relationships?.person?.data?.id;
}

/** Display name of a sideloaded person, falling back to the id. */
export function includedPersonName(
  included: ProductiveIncludedResource[] | undefined,
  personId: string | undefined,
): string {
  if (!personId) return 'unknown person';
  const person = included?.find((r) => r.type === 'people' && r.id === personId);
  const name = person
    ? `${person.attributes.first_name ?? ''} ${person.attributes.last_name ?? ''}`.trim()
    : '';
  return name ? `${name} (ID ${personId})` : `ID ${personId}`;
}
