import { describe, it, expect, beforeAll } from 'vitest';
import { getConfig, type Config } from '../../src/config/index.js';
import { ProductiveAPIClient } from '../../src/api/client.js';
import { getReceivables } from '../../src/tools/receivables.js';
import { getBudgetStatus } from '../../src/tools/budget-status.js';
import { getUnbilledTime } from '../../src/tools/unbilled-time.js';

/**
 * The finance tools against the live sandbox, each checked against figures
 * Productive computes itself, which the tools do not read:
 *
 *   - get_receivables: per invoice, amount_open as of today equals the
 *     invoice's own `amount_unpaid`, to the Rappen; the reference invoices
 *     20260047, 20260057 and 20260061 carry their 30-day terms and the right
 *     aging bucket (AC2).
 *   - get_budget_status: for budgets billed purely by the hour, used_amount
 *     equals the budget's own `budget_used` and used_h its `worked_time`.
 *   - get_unbilled_time: unbilled_h per budget equals the billable time of the
 *     entries Productive marks invoicing_status=1, summed here from raw rows.
 *   - Two calls give identical rows (AC6), each well inside 30 s.
 *
 * Needs PRODUCTIVE_USER_ID of an admin. Read-only, nothing to clean up. Only
 * ids and amounts are logged, never names or notes.
 */

const TODAY = new Date().toISOString().slice(0, 10);

interface Raw {
  data: { id: string; attributes: Record<string, unknown>; relationships?: Record<string, any> }[];
  meta: { total_pages: number };
}

describe.skipIf(!process.env.PRODUCTIVE_API_TOKEN)(
  'finance tools (live sandbox)',
  { timeout: 90_000 },
  () => {
    let config: Config;
    let client: ProductiveAPIClient;

    beforeAll(() => {
      config = getConfig();
      client = new ProductiveAPIClient(config);
    });

    async function rawAll(path: string): Promise<Raw['data']> {
      const base = config.PRODUCTIVE_API_BASE_URL.replace(/\/?$/, '/');
      const rows: Raw['data'] = [];
      for (let page = 1; ; page += 1) {
        const sep = path.includes('?') ? '&' : '?';
        const response = await fetch(`${base}${path}${sep}page[size]=200&page[number]=${page}`, {
          headers: {
            'X-Auth-Token': config.PRODUCTIVE_API_TOKEN,
            'X-Organization-Id': config.PRODUCTIVE_ORG_ID,
            'Content-Type': 'application/vnd.api+json',
          },
        });
        expect(response.ok, `${path} answered ${response.status}`).toBe(true);
        const body = (await response.json()) as Raw;
        rows.push(...body.data);
        if (page >= body.meta.total_pages) return rows;
      }
    }

    it('get_receivables: open amounts match amount_unpaid, reference invoices age correctly', async () => {
      const started = Date.now();
      const result = await getReceivables(client, { status: 'all', limit: 500 }, config);
      expect(Date.now() - started).toBeLessThan(30_000);
      expect(result.meta.truncated).toBe(false);

      const raw = await rawAll('invoices?filter[invoice_state]=2');
      const unpaid = new Map(raw.map((r) => [r.id, Number(r.attributes.amount_unpaid) / 100]));
      for (const row of result.rows) {
        expect(row.amount_open, `invoice ${row.invoice_id}`).toBeCloseTo(
          unpaid.get(row.invoice_id)!,
          2,
        );
      }
      expect(result.rows).toHaveLength(
        raw.filter((r) => String(r.attributes.invoiced_on) <= TODAY).length,
      );

      const byNumber = new Map(result.rows.map((r) => [r.invoice_number, r]));
      for (const number of ['20260047', '20260057', '20260061']) {
        const row = byNumber.get(number);
        if (!row || row.payment_status === 'paid') continue;
        expect(row.payment_terms_days).toBe(30);
        expect(row.due_date).toBe(addDays(row.invoice_date, 30));
        const overdue = Math.max(0, daysBetween(row.due_date!, TODAY));
        expect(row.days_overdue).toBe(overdue);
      }

      const again = await getReceivables(client, { status: 'all', limit: 500 }, config);
      expect(again.rows).toEqual(result.rows);
    });

    it('get_budget_status: hour-billed budgets match budget_used and worked_time', async () => {
      const started = Date.now();
      const result = await getBudgetStatus(
        client,
        { budget_type: 'all', include_closed: true },
        config,
      );
      expect(Date.now() - started).toBeLessThan(30_000);

      const deals = new Map(
        (await rawAll('deals?filter[type]=2')).map((d) => [d.id, d.attributes]),
      );
      const future = await rawAll(`time_entries?filter[after]=${addDays(TODAY, 1)}`);
      let checked = 0;
      for (const row of result.rows) {
        const attrs = deals.get(row.budget_id)!;
        const pureHourly =
          row.billing_model === 'time_and_materials' &&
          !row.data_quality_flags.includes('not_hour_based');
        if (!pureHourly || future.length > 0 || Number(attrs.expense ?? 0) !== 0) continue;
        expect(row.used_amount, `budget ${row.budget_id}`).toBeCloseTo(
          Number(attrs.budget_used) / 100,
          2,
        );
        expect(row.used_h).toBeCloseTo(Number(attrs.worked_time) / 60, 2);
        checked += 1;
      }
      expect(checked).toBeGreaterThan(0);
      expect(
        (await getBudgetStatus(client, { budget_type: 'all', include_closed: true }, config)).rows,
      ).toEqual(result.rows);
    });

    it('get_unbilled_time: unbilled hours match the raw invoicing_status=1 entries', async () => {
      const result = await getUnbilledTime(client, { limit: 500 }, config);
      const services = await rawAll('services?include=deal');
      const billable = new Map(
        services.map((s) => [
          s.id,
          s.attributes.billable === true ? s.relationships?.deal?.data?.id : null,
        ]),
      );
      const open = await rawAll(
        `time_entries?filter[invoicing_status]=1&filter[before]=${TODAY}&include=service`,
      );
      const expected = new Map<string, number>();
      for (const e of open) {
        const budgetId = billable.get(e.relationships?.service?.data?.id);
        if (!budgetId) continue;
        expected.set(
          budgetId,
          (expected.get(budgetId) ?? 0) + Number(e.attributes.billable_time) / 60,
        );
      }
      for (const row of result.rows) {
        expect(row.unbilled_h, `budget ${row.budget_id}`).toBeCloseTo(
          expected.get(row.budget_id) ?? 0,
          2,
        );
      }
      expect((await getUnbilledTime(client, { limit: 500 }, config)).rows).toEqual(result.rows);
    });
  },
);

function addDays(iso: string, days: number): string {
  return new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function daysBetween(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}
