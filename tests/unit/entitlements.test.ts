import { describe, it, expect } from 'vitest';
import {
  balanceOf,
  buildEntitlementQuery,
  entitlementUnit,
  formatAmount,
  parseAmount,
  periodsOverlap,
  pickCovering,
  resolveNewAllocated,
  validateAllocated,
} from '../../src/api/entitlements.js';
import type { ProductiveEntitlement } from '../../src/api/types.js';

function ent(
  id: string,
  start: string,
  end: string,
  allocated = '20.0',
  used = '5.0',
): ProductiveEntitlement {
  return {
    id,
    type: 'entitlements',
    attributes: { start_date: start, end_date: end, allocated, used, pending: '1.0', note: null },
  };
}

describe('entitlement arithmetic', () => {
  it('reads the limitation type as the unit', () => {
    expect(entitlementUnit({ attributes: { name: 'V', limitation_type_id: 2 } })).toBe('days');
    expect(entitlementUnit({ attributes: { name: 'H', limitation_type_id: 3 } })).toBe('minutes');
    expect(entitlementUnit({ attributes: { name: 'S', limitation_type_id: 4 } })).toBe('unlimited');
  });

  it('parses the decimal strings the API sends', () => {
    expect(parseAmount('11.5')).toBe(11.5);
    expect(parseAmount(null)).toBe(0);
    expect(parseAmount('x')).toBe(0);
  });

  it('computes remaining as allocated minus used (used includes pending)', () => {
    expect(balanceOf(ent('1', '2026-01-01', '2026-12-31'))).toEqual({
      allocated: 20,
      used: 5,
      pending: 1,
      remaining: 15,
    });
  });

  it('formats days and minutes', () => {
    expect(formatAmount(1, 'days')).toBe('1 day');
    expect(formatAmount(12.5, 'days')).toBe('12.5 days');
    expect(formatAmount(750, 'minutes')).toBe('12h 30m');
  });

  it('resolves an absolute value or a delta, never both', () => {
    const b = balanceOf(ent('1', '2026-01-01', '2026-12-31'));
    expect(resolveNewAllocated(b, { allocated: 25 }, 'days')).toBe(25);
    expect(resolveNewAllocated(b, { adjust_by: 2.5 }, 'days')).toBe(22.5);
    expect(resolveNewAllocated(b, { adjust_by: 1.5 }, 'minutes')).toBe(90 + 20);
    expect(() => resolveNewAllocated(b, {}, 'days')).toThrow(/exactly one/);
    expect(() => resolveNewAllocated(b, { allocated: 1, adjust_by: 1 }, 'days')).toThrow(
      /exactly one/,
    );
  });

  it('refuses what the API refuses', () => {
    expect(() => validateAllocated(10.3, 'days')).toThrow(/whole or half/);
    expect(() => validateAllocated(4, 'days', 5)).toThrow(/below what is already taken/);
    expect(() => validateAllocated(-1, 'days')).toThrow(/negative/);
    expect(() => validateAllocated(5, 'unlimited')).toThrow(/unlimited/);
    expect(() => validateAllocated(10.5, 'days', 5)).not.toThrow();
  });

  it('detects overlapping inclusive periods', () => {
    const a = { start: '2026-01-01', end: '2026-12-31' };
    expect(periodsOverlap(a, { start: '2026-12-31', end: '2027-12-31' })).toBe(true);
    expect(periodsOverlap(a, { start: '2027-01-01', end: '2027-12-31' })).toBe(false);
  });

  it('picks covering entitlements, the one ending first leading', () => {
    const rows = [
      ent('late', '2026-01-01', '2026-12-31'),
      ent('early', '2026-01-01', '2026-06-30'),
      ent('other', '2027-01-01', '2027-12-31'),
    ];
    expect(pickCovering(rows, '2026-03-01').map((e) => e.id)).toEqual(['early', 'late']);
    expect(pickCovering(rows, '2026-08-01').map((e) => e.id)).toEqual(['late']);
  });

  it('builds the query with include, filters and a fixed sort', () => {
    const q = buildEntitlementQuery({ person_id: '7', event_id: '1', date: '2026-06-01' });
    expect(q).toContain('include=event%2Cperson');
    expect(q).toContain('filter%5Bperson_id%5D=7');
    expect(q).toContain('filter%5Bevent_id%5D=1');
    expect(q).toContain('filter%5Bdate%5D=2026-06-01');
    expect(q).toContain('sort=start_date');
  });
});
