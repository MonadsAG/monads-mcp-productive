import { describe, it, expect } from 'vitest';
import { addDays, centsToAmount, daysBetween, paginate } from '../../src/api/finance-common.js';
import {
  agingBucket,
  computeReceivable,
  selectReceivable,
  type InvoiceFacts,
} from '../../src/api/receivables.js';
import {
  basisOf,
  billingModel,
  computeBudgetStatus,
  exhaustionDate,
  type BudgetActivity,
  type BudgetFacts,
} from '../../src/api/budget-status.js';
import {
  computeUnbilled,
  unbilledCentsByBudget,
  type BudgetRef,
  type EntryFacts,
  type ServiceFacts,
} from '../../src/api/unbilled.js';

function invoice(overrides: Partial<InvoiceFacts> = {}): InvoiceFacts {
  return {
    id: '1',
    number: '20260047',
    organization: 'Monads',
    companyId: '969666',
    companyName: 'Coop',
    budgets: [{ id: '3463286', name: 'Weiterentwicklung OAA 2026 #1' }],
    invoiceDate: '2026-10-03',
    paymentTermsDays: 30,
    payOn: '2026-11-02',
    currency: 'CHF',
    netCents: 3662500,
    taxCents: 296663,
    grossCents: 3959163,
    creditedCents: 0,
    creditNote: false,
    productivePaidCents: 0,
    productiveWrittenOffCents: 0,
    productivePaidOn: null,
    payments: [],
    nameMissing: false,
    ...overrides,
  };
}

describe('finance-common', () => {
  it('converts cents from numbers and decimal strings', () => {
    expect(centsToAmount(2506569)).toBe(25065.69);
    expect(centsToAmount('100000.0')).toBe(1000);
    expect(centsToAmount(null)).toBe(0);
  });

  it('does date arithmetic in whole days', () => {
    expect(addDays('2026-10-03', 30)).toBe('2026-11-02');
    expect(daysBetween('2026-11-02', '2026-12-10')).toBe(38);
  });

  it('pages with an offset cursor and rejects a broken one', () => {
    const rows = [1, 2, 3, 4, 5];
    expect(paginate(rows, 2, undefined)).toEqual({ rows: [1, 2], nextCursor: '2' });
    expect(paginate(rows, 2, '4')).toEqual({ rows: [5], nextCursor: null });
    expect(() => paginate(rows, 2, 'abc')).toThrow(/cursor/);
  });
});

describe('receivables', () => {
  it('ages the reference invoice 20260047 into 31_60 on 2026-12-10', () => {
    const row = computeReceivable(invoice(), '2026-12-10');
    expect(row).toMatchObject({
      due_date: '2026-11-02',
      payment_terms_days: 30,
      amount_open: 39591.63,
      amount_open_net: 36625,
      payment_status: 'unpaid',
      days_overdue: 38,
      aging_bucket: '31_60',
      days_to_payment: null,
      data_quality_flags: [],
    });
  });

  it('puts the bucket edges where the change request draws them', () => {
    expect([0, 1, 30, 31, 60, 61].map(agingBucket)).toEqual([
      'not_due',
      '1_30',
      '1_30',
      '31_60',
      '31_60',
      'over_60',
    ]);
  });

  it('counts only payments made by the reference date', () => {
    const partial = invoice({
      grossCents: 10000,
      netCents: 10000,
      taxCents: 0,
      payments: [
        { date: '2026-11-10', cents: 4000, writtenOff: false },
        { date: '2026-12-01', cents: 6000, writtenOff: false },
      ],
      productivePaidCents: 10000,
    });
    expect(computeReceivable(partial, '2026-11-15')).toMatchObject({
      amount_paid: 40,
      amount_open: 60,
      payment_status: 'partially_paid',
      last_payment_date: '2026-11-10',
    });
    expect(computeReceivable(partial, '2026-12-10')).toMatchObject({
      amount_open: 0,
      payment_status: 'paid',
      days_overdue: 0,
      aging_bucket: 'not_due',
      days_to_payment: 59,
    });
  });

  it('falls back to invoice date + terms, and ages an invoice without terms from its date', () => {
    expect(computeReceivable(invoice({ payOn: null }), '2026-12-10').due_date).toBe('2026-11-02');
    const noTerms = computeReceivable(
      invoice({ payOn: null, paymentTermsDays: null }),
      '2026-10-13',
    );
    expect(noTerms).toMatchObject({ due_date: null, days_overdue: 10 });
    expect(noTerms.data_quality_flags).toContain('no_payment_terms');
  });

  it("uses Productive's paid date when no payment object exists, and says so when there is none", () => {
    const viaInvoice = invoice({ productivePaidCents: 3959163, productivePaidOn: '2026-11-01' });
    expect(computeReceivable(viaInvoice, '2026-12-10')).toMatchObject({
      payment_status: 'paid',
      last_payment_date: '2026-11-01',
      data_quality_flags: [],
    });
    const undated = computeReceivable(invoice({ productivePaidCents: 3959163 }), '2026-12-10');
    expect(undated.payment_status).toBe('paid');
    expect(undated.data_quality_flags).toContain('paid_without_payment_date');
  });

  it('flags a write-off, a payment total that disagrees, and a payment before the invoice', () => {
    const row = computeReceivable(
      invoice({
        grossCents: 10000,
        payments: [
          { date: '2026-10-01', cents: 9000, writtenOff: false },
          { date: '2026-10-05', cents: 1000, writtenOff: true },
        ],
        productivePaidCents: 8000,
        productiveWrittenOffCents: 1000,
      }),
      '2026-12-10',
    );
    expect(row.payment_status).toBe('paid');
    expect(row.data_quality_flags).toEqual(
      expect.arrayContaining(['amount_mismatch', 'written_off', 'paid_before_invoice_date']),
    );
  });

  it('selects by status, invoice date and DSO window', () => {
    const open = computeReceivable(invoice(), '2026-12-10');
    expect(selectReceivable(open, { asOf: '2026-12-10', status: 'open' })).toBe(true);
    expect(selectReceivable(open, { asOf: '2026-12-10', status: 'paid' })).toBe(false);
    expect(selectReceivable(open, { asOf: '2026-10-02', status: 'all' })).toBe(false);
    const paid = computeReceivable(
      invoice({ payments: [{ date: '2026-11-20', cents: 3959163, writtenOff: false }] }),
      '2026-12-10',
    );
    const dso = { asOf: '2026-12-10', status: 'paid' as const };
    expect(selectReceivable(paid, { ...dso, paidFrom: '2026-11-01' })).toBe(true);
    expect(selectReceivable(paid, { ...dso, paidFrom: '2026-12-01' })).toBe(false);
  });
});

function service(overrides: Partial<ServiceFacts> = {}): ServiceFacts {
  return {
    id: 's1',
    name: 'SAP Senior Consultant',
    budgetId: 'b1',
    billable: true,
    billingTypeId: 2,
    priceCents: 25000,
    unitId: 1,
    billableMinutesTotal: 6000,
    ...overrides,
  };
}

function entry(overrides: Partial<EntryFacts> = {}): EntryFacts {
  return {
    id: 'e1',
    date: '2026-12-01',
    serviceId: 's1',
    personId: 'p1',
    minutes: 120,
    billableMinutes: 120,
    approved: true,
    invoicingStatus: 1,
    ...overrides,
  };
}

function budget(overrides: Partial<BudgetFacts> = {}): BudgetFacts {
  return {
    id: 'b1',
    name: 'Budget A',
    organization: 'Monads',
    companyId: 'c1',
    companyName: 'Coop',
    projectId: 'pr1',
    projectName: 'Projekt',
    responsibleId: 'p1',
    responsibleName: 'Fabian Diehl',
    internal: false,
    open: true,
    startDate: '2026-01-01',
    endDate: '2026-12-31',
    currency: 'CHF',
    capCents: 5000000,
    capMinutes: 12000,
    workedMinutes: 6000,
    nameMissing: false,
    ...overrides,
  };
}

function activity(overrides: Partial<BudgetActivity> = {}): BudgetActivity {
  return {
    services: [service()],
    recentEntries: [],
    invoicedCents: 0,
    unbilledCents: 0,
    plannedMinutes: 0,
    bookingsAfterEnd: false,
    ...overrides,
  };
}

const SETTINGS = { asOf: '2026-12-10', windowStart: '2026-11-13', windowWeeks: 4 };

describe('budget status', () => {
  it('reads the billing model off the billable services', () => {
    expect(billingModel([service()])).toBe('time_and_materials');
    expect(billingModel([service({ billingTypeId: 1 })])).toBe('fixed_price');
    expect(billingModel([service(), service({ id: 's2', billingTypeId: 1 })])).toBe('mixed');
    expect(billingModel([service({ billable: false })])).toBe('none');
  });

  it('measures pure T&M with an hour cap in hours, everything else in money', () => {
    expect(basisOf('time_and_materials', 100, 60)).toBe('hours');
    expect(basisOf('mixed', 100, 60)).toBe('amount');
    expect(basisOf('fixed_price', null, 60)).toBe('hours');
    expect(basisOf('time_and_materials', 100, null)).toBe('amount');
  });

  it('reports a budget without a cap with null cap figures and no_cap (AC5)', () => {
    const row = computeBudgetStatus(
      budget({ capCents: 0, capMinutes: null }),
      activity(),
      SETTINGS,
    );
    expect(row).toMatchObject({
      cap_h: null,
      cap_amount: null,
      remaining_h: null,
      remaining_amount: null,
      burn_ratio: null,
      forecast_exhaustion_date: null,
    });
    expect(row.data_quality_flags).toContain('no_cap');
  });

  it('takes entries after the reference date off the running totals', () => {
    const row = computeBudgetStatus(
      budget(),
      activity({
        recentEntries: [
          entry({ date: '2026-12-01', minutes: 600, billableMinutes: 600 }),
          entry({ id: 'e2', date: '2026-12-15', minutes: 120, billableMinutes: 120 }),
          entry({ id: 'e3', date: '2026-12-16', minutes: 60, approved: false }),
        ],
      }),
      SETTINGS,
    );
    // 6000 worked minus 120 + 60 after as_of; value 6000 billable min x 250 minus the approved 120.
    expect(row.used_h).toBe(97);
    expect(row.used_amount).toBe(24500);
    expect(row.basis).toBe('hours');
    expect(row.burn_ratio).toBe(97 / 200);
    expect(row.avg_weekly_burn).toBe(2.5);
    expect(row.forecast_exhaustion_date).toBe(addDays('2026-12-10', Math.ceil((103 / 2.5) * 7)));
    expect(row.days_exhaustion_before_end).toBe(
      daysBetween(row.forecast_exhaustion_date as string, '2026-12-31'),
    );
  });

  it('forecasts as_of once exhausted and nothing when nothing burns', () => {
    expect(exhaustionDate(-5, 10, '2026-12-10')).toBe('2026-12-10');
    expect(exhaustionDate(50, 0, '2026-12-10')).toBeNull();
    expect(exhaustionDate(null, 10, '2026-12-10')).toBeNull();
  });

  it('leaves money ratios of a fixed-price budget undetermined instead of reporting 0', () => {
    const row = computeBudgetStatus(
      budget({ capMinutes: null }),
      activity({ services: [service({ billingTypeId: 1, unitId: 2 })] }),
      SETTINGS,
    );
    expect(row).toMatchObject({
      billing_model: 'fixed_price',
      burn_ratio: null,
      remaining_amount: null,
    });
    expect(row.data_quality_flags).toContain('not_hour_based');
  });

  it('flags an ended open budget, bookings after the end and a non-billable service', () => {
    const row = computeBudgetStatus(
      budget({ endDate: '2026-11-30' }),
      activity({
        services: [service(), service({ id: 's2', billable: false })],
        bookingsAfterEnd: true,
      }),
      SETTINGS,
    );
    expect(row.data_quality_flags).toEqual(
      expect.arrayContaining([
        'ended_but_open',
        'bookings_after_end',
        'service_without_billable_flag',
      ]),
    );
  });
});

const REF: BudgetRef = {
  id: 'b1',
  name: 'Budget A',
  organization: 'Monads',
  companyId: 'c1',
  companyName: 'Coop',
  currency: 'CHF',
  nameMissing: false,
};

describe('unbilled time', () => {
  const services = new Map([
    ['s1', service()],
    ['s2', service({ id: 's2', name: 'Pauschale', billingTypeId: 1 })],
    ['s3', service({ id: 's3', name: 'Intern', billable: false })],
  ]);
  const entries = [
    entry({ id: 'a', billableMinutes: 60, date: '2026-11-03' }),
    entry({ id: 'b', billableMinutes: 30, approved: false }),
    entry({ id: 'c', billableMinutes: 90, invoicingStatus: 2 }),
    entry({ id: 'd', billableMinutes: 600, invoicingStatus: 3 }),
    entry({ id: 'e', serviceId: 's2', billableMinutes: 45 }),
    entry({ id: 'f', serviceId: 's3', billableMinutes: 999 }),
    entry({ id: 'g', billableMinutes: 15, date: '2026-12-20' }),
  ];
  const input = {
    entries,
    services,
    budgets: new Map([['b1', REF]]),
    personNames: new Map([['p1', 'Fabian Diehl']]),
    dateTo: '2026-12-10',
  };

  it('separates drafts, splits by approval and skips finalized, non-billable and later entries', () => {
    const [row] = computeUnbilled({ ...input, groupBy: 'budget' });
    expect(row).toMatchObject({
      unbilled_h: 135 / 60,
      unbilled_amount: 375,
      on_draft_h: 1.5,
      on_draft_amount: 375,
      approved_h: 105 / 60,
      unapproved_h: 0.5,
      oldest_entry_date: '2026-11-03',
      service_id: null,
      person_id: null,
      data_quality_flags: ['fixed_price_budget'],
    });
  });

  it('groups per service and per person with names', () => {
    const perService = computeUnbilled({ ...input, groupBy: 'budget_service' });
    expect(perService.map((r) => [r.service_name, r.unbilled_h])).toEqual([
      ['Pauschale', 0.75],
      ['SAP Senior Consultant', 1.5],
    ]);
    const [perPerson] = computeUnbilled({ ...input, groupBy: 'budget_person' });
    expect(perPerson).toMatchObject({ person_id: 'p1', person_name: 'Fabian Diehl' });
  });

  it('flags an hourly service without a price', () => {
    const [row] = computeUnbilled({
      ...input,
      services: new Map([['s1', service({ priceCents: null })]]),
      entries: [entry()],
      groupBy: 'budget',
    });
    expect(row.data_quality_flags).toEqual(['no_price_on_service']);
  });

  it('sums the value on no invoice per budget for get_budget_status', () => {
    expect(unbilledCentsByBudget(entries, services, '2026-12-10').get('b1')).toBe(37500);
  });
});
