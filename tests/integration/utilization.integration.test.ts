import { describe, it, expect, beforeAll } from 'vitest';
import { getConfig, type Config } from '../../src/config/index.js';
import { ProductiveAPIClient } from '../../src/api/client.js';
import type { ProductiveBooking, ProductiveResponse } from '../../src/api/types.js';
import { getUtilization, type UtilizationResult } from '../../src/tools/utilization.js';

/**
 * get_utilization against the live sandbox, checked against sources the tool
 * does not use itself:
 *
 *   - AC2/AC3: booked and billable hours per person for 11/2026 must match
 *     Productive's own time-entry report (`reports/time_entry_reports`,
 *     grouped by person) to 0.01 h. The tool sums raw time entries; the report
 *     is computed by Productive, so agreement proves the paging, the person
 *     filter and the choice of `billable_time`.
 *   - AC5: absence_h must equal the raw `total_time` of the approved time-off
 *     bookings (public holidays included) that lie wholly inside the window --
 *     no proration involved.
 *   - capacity_net = gross - absence on every row.
 *   - The team view comes from the caller's Productive permissions alone.
 *   - The response time stays under the 20 s the requirement sets.
 *
 * Needs PRODUCTIVE_USER_ID, a caller whose role may see all time entries and
 * absences (an admin); without the token the file skips. Nothing else is
 * configured. Read-only: nothing to clean up. Only ids and hours are logged,
 * never names or notes.
 *
 *     npx vitest run tests/integration/utilization.integration.test.ts \
 *       --reporter=verbose --disable-console-intercept
 */

const NOVEMBER = { date_from: '2026-11-01', date_to: '2026-11-30' };

/** A half-year with holiday bookings in the sandbox (Easter, Ascension, Whit Monday). */
const HALF_YEAR = { date_from: '2026-01-01', date_to: '2026-06-30' };

interface ReportRow {
  attributes: { total_time: number; total_billable_time: number };
  relationships?: { person?: { data?: { id: string } } };
}

describe.skipIf(!process.env.PRODUCTIVE_API_TOKEN)('get_utilization (live sandbox)', () => {
  let config: Config;
  let client: ProductiveAPIClient;

  beforeAll(() => {
    config = getConfig();
    client = new ProductiveAPIClient(config);
  });

  async function raw<T>(path: string): Promise<T> {
    const base = config.PRODUCTIVE_API_BASE_URL.replace(/\/?$/, '/');
    const response = await fetch(`${base}${path}`, {
      headers: {
        'X-Auth-Token': config.PRODUCTIVE_API_TOKEN,
        'X-Organization-Id': config.PRODUCTIVE_ORG_ID,
        'Content-Type': 'application/vnd.api+json',
      },
    });
    expect(response.ok, `${path} answered ${response.status}`).toBe(true);
    return (await response.json()) as T;
  }

  it('AC2/AC3: booked and billable hours match the Productive time report for 11/2026', async () => {
    expect(config.PRODUCTIVE_USER_ID, 'PRODUCTIVE_USER_ID must be set').toBeTruthy();

    const started = Date.now();
    const result = await getUtilization(client, NOVEMBER, config);
    const elapsed = Date.now() - started;
    console.error(`[utilization] ${result.rows.length} rows in ${elapsed} ms`);
    expect(elapsed).toBeLessThan(20_000);
    expect(result.meta.truncated).toBe(false);
    expect(result.meta.warnings.map((w) => w.code)).not.toContain('restricted_to_caller');

    const report = await raw<{ data: ReportRow[]; included?: unknown[] }>(
      'reports/time_entry_reports?filter[after]=2026-11-01&filter[before]=2026-11-30&group=person&include=person&page[size]=200',
    );
    const expected = new Map(
      report.data
        .filter((r) => r.relationships?.person?.data?.id)
        .map((r) => [r.relationships!.person!.data!.id, r.attributes]),
    );
    expect(expected.size).toBeGreaterThan(0);

    for (const row of result.rows) {
      const want = expected.get(row.person_id);
      const wantBooked = (want?.total_time ?? 0) / 60;
      const wantBillable = (want?.total_billable_time ?? 0) / 60;
      console.error(
        `[utilization] person ${row.person_id}: booked ${row.booked_h}/${wantBooked} billable ${row.billable_h}/${wantBillable}`,
      );
      expect(Math.abs(row.booked_h - wantBooked)).toBeLessThanOrEqual(0.01);
      expect(Math.abs(row.billable_h - wantBillable)).toBeLessThanOrEqual(0.01);
    }

    // Every person with time in the report is an employee row of ours.
    const reported = new Set(result.rows.map((r) => r.person_id));
    for (const id of expected.keys()) expect(reported.has(id), `person ${id} missing`).toBe(true);
  });

  it('AC5: absence_h equals the booked time off, holidays included; net = gross - absence', async () => {
    const result: UtilizationResult = await getUtilization(client, HALF_YEAR, config);
    expect(result.meta.warnings.map((w) => w.code)).not.toContain('restricted_to_caller');

    // Every time-off type, read at runtime -- remote work is presence, not absence.
    const events = await raw<{
      data: Array<{ id: string; attributes: { absence_type?: string } }>;
    }>('events?page[size]=200');
    const timeOff = events.data.filter((e) => e.attributes.absence_type === 'time_off');
    expect(timeOff.length).toBeGreaterThan(0);
    const bookings = await raw<ProductiveResponse<ProductiveBooking>>(
      `bookings?filter[after]=${HALF_YEAR.date_from}&filter[before]=${HALF_YEAR.date_to}&filter[event_id]=${timeOff.map((e) => e.id).join(',')}&include=person&page[size]=200`,
    );

    // Raw total_time is only the right figure for bookings wholly inside the
    // window; a person with one that crosses an edge is pro-rated and skipped.
    const inside = new Map<string, number>();
    const straddling = new Set<string>();
    for (const b of bookings.data) {
      const a = b.attributes;
      const personId = b.relationships?.person?.data?.id;
      if (!personId || a.approved !== true || a.canceled || a.rejected) continue;
      if (a.started_on < HALF_YEAR.date_from || a.ended_on > HALF_YEAR.date_to) {
        straddling.add(personId);
        continue;
      }
      inside.set(personId, (inside.get(personId) ?? 0) + (a.total_time ?? 0));
    }
    expect(inside.size, 'the sandbox has no absences in the window').toBeGreaterThan(0);

    let compared = 0;
    for (const row of result.rows) {
      if (row.capacity_gross_h !== null && row.capacity_net_h !== null) {
        const net = row.capacity_gross_h - row.absence_h;
        expect(Math.abs(row.capacity_net_h - net)).toBeLessThanOrEqual(0.001);
      }
      if (straddling.has(row.person_id)) continue;
      const want = (inside.get(row.person_id) ?? 0) / 60;
      console.error(`[utilization] person ${row.person_id}: absence ${row.absence_h}/${want}`);
      expect(Math.abs(row.absence_h - want)).toBeLessThanOrEqual(0.01);
      compared += 1;
    }
    expect(compared).toBeGreaterThan(0);
  });
});
