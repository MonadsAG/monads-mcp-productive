import { describe, it, expect, vi } from 'vitest';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { ProductiveAPIClient } from '../../src/api/client.js';
import { getReceivables, getReceivablesDefinition } from '../../src/tools/receivables.js';
import { getBudgetStatus, getBudgetStatusDefinition } from '../../src/tools/budget-status.js';
import { getUnbilledTime, getUnbilledTimeDefinition } from '../../src/tools/unbilled-time.js';
import { listInvoicesTool } from '../../src/tools/invoices.js';

const NOW = new Date('2026-12-10T18:00:00Z');
const ADMIN = { PRODUCTIVE_USER_ID: '1' };
const STAFF = { PRODUCTIVE_USER_ID: '2' };

const rel = (type: string, id: string | null) => ({ data: id ? { type, id } : null });

const subsidiary = { id: '45560', type: 'subsidiaries', attributes: { name: 'Monads' } };
const coop = { id: '969666', type: 'companies', attributes: { name: 'Coop' } };
const project = {
  id: '627678',
  type: 'projects',
  attributes: { name: 'Weiterentwicklung OAA', project_type_id: 2 },
};
const fabian = {
  id: '1',
  type: 'people',
  attributes: { first_name: 'Fabian', last_name: 'Diehl' },
};

const deal = {
  id: '3463286',
  type: 'deals',
  attributes: {
    name: 'Weiterentwicklung OAA 2026 #1',
    currency: 'CHF',
    date: '2026-01-01',
    end_date: null,
    closed_at: null,
    budget_total: 9900000,
    budgeted_time: 23580,
    worked_time: 74670,
  },
  relationships: {
    company: rel('companies', '969666'),
    project: rel('projects', '627678'),
    responsible: rel('people', '1'),
    subsidiary: rel('subsidiaries', '45560'),
  },
};

const svc = {
  id: '11799930',
  type: 'services',
  attributes: {
    name: 'SAP Senior Consultant',
    billable: true,
    billing_type_id: 2,
    unit_id: 1,
    price: 25000.0,
    billable_time: 70110,
  },
  relationships: { deal: rel('deals', '3463286') },
};

function entry(id: string, date: string, minutes: number, status: number, approved = true) {
  return {
    id,
    type: 'time_entries',
    attributes: {
      date,
      time: minutes,
      billable_time: minutes,
      approved,
      invoicing_status: status,
    },
    relationships: { service: rel('services', '11799930'), person: rel('people', '1') },
  };
}

const attribution = {
  id: '1756893',
  type: 'invoice_attributions',
  attributes: { amount: 3662500 },
  relationships: { budget: rel('deals', '3463286'), invoice: rel('invoices', null) },
};

const invoice = {
  id: '1568780',
  type: 'invoices',
  attributes: {
    number: '20260047',
    invoiced_on: '2026-10-03',
    pay_on: '2026-11-02',
    payment_terms: 30,
    payment_terms_days: null,
    currency: 'CHF',
    amount: 3662500,
    amount_tax: 296663,
    amount_with_tax: 3959163,
    amount_paid: 0,
    amount_unpaid: 3959163,
    amount_written_off: 0,
    amount_credited_with_tax: 0,
    invoice_type_id: 1,
    paid_on: null,
    finalized_on: '2026-10-03',
  },
  relationships: {
    company: rel('companies', '969666'),
    subsidiary: rel('subsidiaries', '45560'),
    invoice_attributions: { data: [{ type: 'invoice_attributions', id: '1756893' }] },
  },
};

function page(rows: unknown[], included: unknown[] = []) {
  return { data: rows, included, meta: { total_count: rows.length, total_pages: 1 } };
}

function client(options: { admin?: Set<string> } = {}) {
  const admin = options.admin ?? new Set(['1']);
  const entries = [
    entry('e1', '2026-11-20', 120, 1),
    entry('e2', '2026-12-01', 60, 1, false),
    entry('e3', '2026-12-02', 30, 2),
  ];
  const mock = {
    personHasPermissions: vi.fn(async (id: string) => admin.has(id)),
    listSubsidiaries: vi.fn(async () => page([subsidiary])),
    listFinalizedInvoices: vi.fn(async () =>
      page([invoice], [coop, subsidiary, attribution, { ...deal, relationships: {} }]),
    ),
    listPayments: vi.fn(async () => page([])),
    listBudgetsForStatus: vi.fn(async () => page([deal], [coop, project, fabian, subsidiary])),
    listServicesOfBudgets: vi.fn(async () => page([svc])),
    listTimeEntriesOfBudgets: vi.fn(async (p: { invoicing_status?: string }) =>
      page(p.invoicing_status ? entries : entries, [fabian]),
    ),
    listBookings: vi.fn(async () => page([])),
    listEmployees: vi.fn(async () => page([])),
  };
  return mock as typeof mock & ProductiveAPIClient;
}

const validator = new AjvJsonSchemaValidator();

describe('finance tools: output contract', () => {
  it.each([
    ['get_receivables', getReceivables, getReceivablesDefinition, {}],
    ['get_budget_status', getBudgetStatus, getBudgetStatusDefinition, {}],
    [
      'get_unbilled_time',
      getUnbilledTime,
      getUnbilledTimeDefinition,
      { group_by: 'budget_person' },
    ],
  ] as const)(
    '%s validates against its outputSchema and is deterministic',
    async (_, fn, def, args) => {
      const first = await fn(client(), args, ADMIN, NOW);
      const result = validator.getValidator(def.outputSchema as never)(first);
      expect(result.errors ?? null, JSON.stringify(result.errors)).toBeNull();
      expect(first.rows.length).toBeGreaterThan(0);
      expect((await fn(client(), args, ADMIN, NOW)).rows).toEqual(first.rows);
      expect(def.annotations.readOnlyHint).toBe(true);
    },
  );

  it('never returns an *_id without its *_name (AC3)', async () => {
    const results = [
      await getReceivables(client(), {}, ADMIN, NOW),
      await getBudgetStatus(client(), {}, ADMIN, NOW),
      await getUnbilledTime(client(), { group_by: 'budget_person' }, ADMIN, NOW),
    ];
    for (const { rows } of results) {
      for (const row of rows as Record<string, unknown>[]) {
        for (const [key, value] of Object.entries(row)) {
          if (!key.endsWith('_id') || value === null) continue;
          const name =
            key === 'invoice_id' ? row.invoice_number : row[key.replace(/_id$/, '_name')];
          expect(typeof name === 'string' && name.trim() !== '', `${key} without name`).toBe(true);
        }
      }
    }
  });
});

describe('get_receivables', () => {
  it('reports 20260047 with the terms on file and in the 31_60 bucket', async () => {
    const { rows, meta } = await getReceivables(client(), {}, ADMIN, NOW);
    expect(meta).toMatchObject({ as_of: '2026-12-10', currency: 'CHF', next_cursor: null });
    expect(rows[0]).toMatchObject({
      invoice_number: '20260047',
      company_name: 'Coop',
      budget_names: ['Weiterentwicklung OAA 2026 #1'],
      payment_terms_days: 30,
      due_date: '2026-11-02',
      aging_bucket: '31_60',
    });
  });

  it('rejects an unknown organization with the known names', async () => {
    await expect(
      getReceivables(client(), { organization: 'Valuelink' }, ADMIN, NOW),
    ).rejects.toThrow(/Known organizations: Monads/);
  });

  it('pages with limit and cursor', async () => {
    const c = client();
    c.listFinalizedInvoices.mockResolvedValue(
      page(
        [
          invoice,
          { ...invoice, id: '2', attributes: { ...invoice.attributes, number: '20260048' } },
        ],
        [coop, subsidiary, attribution],
      ),
    );
    const first = await getReceivables(c, { limit: 1 }, ADMIN, NOW);
    expect(first.meta.next_cursor).toBe('1');
    const second = await getReceivables(c, { limit: 1, cursor: '1' }, ADMIN, NOW);
    expect(second.rows[0].invoice_number).toBe('20260048');
    expect(second.meta.next_cursor).toBeNull();
  });
});

describe('get_budget_status and get_unbilled_time: rights (AC4)', () => {
  it('gives an admin every budget', async () => {
    const c = client();
    await getBudgetStatus(c, {}, ADMIN, NOW);
    expect(c.listBudgetsForStatus.mock.calls[0][0].responsible_id).toBeUndefined();
  });

  it('narrows a caller without budgets_view_all to the budgets they are responsible for', async () => {
    const c = client();
    const result = await getUnbilledTime(c, {}, STAFF, NOW);
    expect(c.listBudgetsForStatus.mock.calls[0][0].responsible_id).toBe('2');
    expect(result.meta.warnings.map((w) => w.code)).toContain('restricted_to_own_budgets');
  });

  it('refuses to run without knowing the caller', async () => {
    await expect(getBudgetStatus(client(), {}, {}, NOW)).rejects.toThrow(/who is calling/);
  });
});

describe('get_budget_status', () => {
  it('computes the row from the running totals and the entries after as_of', async () => {
    const { rows } = await getBudgetStatus(client(), { as_of: '2026-11-30' }, ADMIN, NOW);
    expect(rows[0]).toMatchObject({
      budget_name: 'Weiterentwicklung OAA 2026 #1',
      project_name: 'Weiterentwicklung OAA',
      responsible_name: 'Fabian Diehl',
      organization: 'Monads',
      billing_model: 'time_and_materials',
      basis: 'hours',
      cap_h: 393,
      // 74670 minutes minus the 90 tracked after 2026-11-30.
      used_h: (74670 - 90) / 60,
      invoiced_amount: 36625,
      unbilled_amount: 500,
    });
  });
});

describe('get_unbilled_time', () => {
  it('rejects date_from after date_to', async () => {
    await expect(
      getUnbilledTime(client(), { date_from: '2026-12-11', date_to: '2026-12-10' }, ADMIN, NOW),
    ).rejects.toThrow(/after date_to/);
  });

  it('reports drafts apart from the unbilled time', async () => {
    const { rows } = await getUnbilledTime(client(), {}, ADMIN, NOW);
    expect(rows[0]).toMatchObject({
      unbilled_h: 3,
      unbilled_amount: 750,
      on_draft_h: 0.5,
      approved_h: 2,
      unapproved_h: 1,
      oldest_entry_date: '2026-11-20',
    });
  });
});

describe('list_invoices quick win', () => {
  const listClient = {
    listInvoices: vi.fn(async () => page([invoice], [coop])),
  } as unknown as ProductiveAPIClient;

  it('returns JSON rows with due date, net amount and payment date by default', async () => {
    const out = await listInvoicesTool(listClient, {});
    const { rows } = JSON.parse(out.content[0].text);
    expect(rows[0]).toMatchObject({
      invoice_number: '20260047',
      company_name: 'Coop',
      due_date: '2026-11-02',
      payment_date: null,
      amount_net: 36625,
      amount_gross: 39591.63,
      amount_open: 39591.63,
      state: 'finalized',
      payment_status: 'unpaid',
    });
  });

  it('keeps the former text with format "text"', async () => {
    const out = await listInvoicesTool(listClient, { format: 'text' });
    expect(out.content[0].text).toMatch(/^Found 1 invoice\(s\):/);
  });
});
