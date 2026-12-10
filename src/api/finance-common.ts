/**
 * Shared building blocks of the three finance tools (`get_receivables`,
 * `get_budget_status`, `get_unbilled_time`).
 *
 * Pure functions only: money and time conversion, date arithmetic, the
 * cursor paging every tool uses, and reading names off sideloaded resources.
 * No API calls and no clock, so every rule is unit-testable without mocks.
 */
import type { ProductiveIncludedResource } from './types.js';

/** Version of the output shape of the finance tools. A breaking change bumps the major. */
export const FINANCE_SCHEMA_VERSION = '1.0';

/** Default and ceiling of `limit`, as the change request sets them. */
export const DEFAULT_ROW_LIMIT = 200;
export const MAX_ROW_LIMIT = 500;

const DAY_MS = 86_400_000;

/**
 * Amounts arrive in cents, as JSON numbers on some resources and as decimal
 * strings on others ("2506569", "100000.0"). Anything unreadable counts as 0:
 * callers flag that case themselves where it matters.
 */
export function centsToAmount(value: unknown): number {
  const cents = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''));
  return Number.isFinite(cents) ? cents / 100 : 0;
}

/** True when the value is a readable number of cents (0 included). */
export function hasCents(value: unknown): boolean {
  if (value === null || value === undefined || value === '') return false;
  const cents = typeof value === 'number' ? value : Number.parseFloat(String(value));
  return Number.isFinite(cents);
}

/** Minutes, as Productive counts time, to decimal hours. */
export function minutesToHours(minutes: unknown): number {
  return typeof minutes === 'number' && Number.isFinite(minutes) ? minutes / 60 : 0;
}

function toTime(iso: string): number {
  return Date.parse(`${iso}T00:00:00Z`);
}

/** The ISO date `days` after (or, negative, before) `iso`. */
export function addDays(iso: string, days: number): string {
  return new Date(toTime(iso) + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  return Math.round((toTime(to) - toTime(from)) / DAY_MS);
}

/** The date part of an ISO date or timestamp, or null when there is none. */
export function isoDateOf(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  return value.slice(0, 10);
}

/** The id of a to-one relationship, or null for a missing link or a stub. */
export function relationshipId(
  relationships: Record<string, unknown> | undefined,
  name: string,
): string | null {
  const rel = relationships?.[name] as { data?: { id?: unknown } | null } | undefined;
  const id = rel?.data?.id;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : null;
}

/** Index sideloaded resources by `type:id` for constant-time lookups. */
export function indexIncluded(
  included: ProductiveIncludedResource[],
): Map<string, ProductiveIncludedResource> {
  const map = new Map<string, ProductiveIncludedResource>();
  for (const resource of included) map.set(`${resource.type}:${resource.id}`, resource);
  return map;
}

/** The display name of a sideloaded resource: `name`, or a person's full name. */
export function nameOf(resource: ProductiveIncludedResource | undefined): string | null {
  if (!resource) return null;
  const a = resource.attributes ?? {};
  if (typeof a.name === 'string' && a.name.trim() !== '') return a.name.trim();
  const full = [a.first_name, a.last_name]
    .filter((part): part is string => typeof part === 'string' && part.trim() !== '')
    .join(' ');
  return full.trim() !== '' ? full.trim() : null;
}

/**
 * A name for every reference, never an empty one: the cockpits show names
 * only, so a reference whose resource was not sideloaded (or has a blank name)
 * still reads as something a person can recognise, and the row says why.
 */
export function displayName(
  resource: ProductiveIncludedResource | undefined,
  kind: string,
  id: string,
): { name: string; missing: boolean } {
  const name = nameOf(resource);
  return name ? { name, missing: false } : { name: `${kind} ${id}`, missing: true };
}

/** Case- and whitespace-insensitive comparison of an organization filter. */
export function sameName(a: string | null, b: string): boolean {
  return (a ?? '').trim().toLocaleLowerCase('de') === b.trim().toLocaleLowerCase('de');
}

/**
 * Cursor paging over a fully computed, deterministically sorted result.
 *
 * The cursor is the offset of the next row, as a plain decimal string -- the
 * rows are computed in one go and sorted by a stable key, so an offset is all
 * a follow-up call needs. An unreadable cursor is a caller error.
 */
export function paginate<T>(
  rows: T[],
  limit: number,
  cursor: string | undefined,
): { rows: T[]; nextCursor: string | null } {
  const offset = cursor === undefined || cursor === '' ? 0 : Number(cursor);
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError(
      `cursor "${cursor}" is not valid; pass the next_cursor of a previous call`,
    );
  }
  const slice = rows.slice(offset, offset + limit);
  const next = offset + limit < rows.length ? String(offset + limit) : null;
  return { rows: slice, nextCursor: next };
}

/** Sort key helper: compare by name (German collation), then by id. */
export function byNameThenId(
  a: { name: string; id: string },
  b: { name: string; id: string },
): number {
  return a.name.localeCompare(b.name, 'de') || compareIds(a.id, b.id);
}

/** Numeric ids compare as numbers, so "9" sorts before "10". */
export function compareIds(a: string, b: string): number {
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb) && na !== nb) return na - nb;
  return a.localeCompare(b);
}
