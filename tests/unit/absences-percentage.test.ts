import { describe, it, expect, vi } from 'vitest';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { ProductiveAPIClient } from '../../src/api/client.js';
import type { ProductiveBooking } from '../../src/api/types.js';
import { createAbsenceTool, listAbsencesTool } from '../../src/tools/absences.js';

/** 6.4 h Mon-Fri, the contract behind sandbox reference booking 34548413. */
const PART_TIME = JSON.stringify([
  ['2026-01-01', null, [6.4, 6.4, 6.4, 6.4, 6.4, 0, 0, 6.4, 6.4, 6.4, 6.4, 6.4, 0, 0], 1],
]);

const SICK_LEAVE = {
  id: '3',
  type: 'events',
  attributes: { name: 'Sick Leave', half_day_bookings: false, event_type_id: 1 },
};

const OCTOBER = { date_from: '2026-10-01', date_to: '2026-10-31' };

function absence(id: string, attrs: Record<string, unknown> = {}): ProductiveBooking {
  return {
    id,
    type: 'bookings',
    relationships: {
      person: { data: { id: '7', type: 'people' } },
      event: { data: { id: '3', type: 'events' } },
    },
    attributes: { ...OCTOBER_DATES, ...attrs },
  } as ProductiveBooking;
}

const OCTOBER_DATES = { started_on: '2026-10-01', ended_on: '2026-10-31' };

/** What Productive answers for a 20 % absence over October: it fills total_time itself. */
const CREATED = {
  booking_method_id: 2,
  percentage: 20,
  hours: null,
  time: null,
  total_time: 1694,
  total_working_days: 22,
  approved: true,
};

function mockClient(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    listEvents: vi.fn().mockResolvedValue({ data: [SICK_LEAVE] }),
    getPerson: vi.fn().mockResolvedValue({
      data: {
        id: '7',
        type: 'people',
        attributes: { first_name: 'Marc', availabilities: PART_TIME },
      },
    }),
    listBookings: vi.fn().mockResolvedValue({ data: [] }),
    createBooking: vi.fn().mockResolvedValue({ data: absence('100', CREATED) }),
    ...overrides,
  } as unknown as ProductiveAPIClient;
}

async function rejection(promise: Promise<unknown>): Promise<McpError> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(McpError);
  return error as McpError;
}

const base = { person_id: '7', absence_type: 'Sick Leave', ...OCTOBER };

describe('createAbsenceTool with a percentage', () => {
  it('books method 2 with only the percentage, like the Productive UI', async () => {
    const client = mockClient();

    const result = await createAbsenceTool(client, { ...base, percentage: 20, confirm: true }, {});

    const payload = vi.mocked(client.createBooking).mock.calls[0][0];
    expect(payload.data.attributes).toMatchObject({ booking_method_id: 2, percentage: 20 });
    expect(payload.data.attributes).not.toHaveProperty('hours');
    expect(payload.data.attributes).not.toHaveProperty('time');
    expect(payload.data.attributes).not.toHaveProperty('total_time');
    // The result reports Productive's own figure, not our estimate.
    expect(result.content[0].text).toContain('Amount: 20%');
    expect(result.content[0].text).toContain('Total: 28h 14m');
  });

  it('previews the percentage, the working days and the estimated total', async () => {
    const client = mockClient();

    const result = await createAbsenceTool(client, { ...base, percentage: 20 }, {});
    const text = result.content[0].text;

    expect(text).toContain('Working days: 22');
    expect(text).toContain('Amount: 20% of contracted time');
    expect(text).toContain('Estimated total: 28h 14m');
    expect(text).toContain('Booking method: 2');
    expect(text).not.toContain('Hours per day');
    expect(client.createBooking).not.toHaveBeenCalled();
  });

  it('leaves the total to Productive when the person has no pattern', async () => {
    const client = mockClient({
      getPerson: vi.fn().mockResolvedValue({ data: { id: '7', type: 'people', attributes: {} } }),
    });

    const result = await createAbsenceTool(client, { ...base, percentage: 20 }, {});

    expect(result.content[0].text).toContain("Productive computes it from the person's contract");
  });

  it('refuses percentage together with hours_per_day and books nothing', async () => {
    const client = mockClient();

    const error = await rejection(
      createAbsenceTool(client, { ...base, percentage: 20, hours_per_day: 4, confirm: true }, {}),
    );

    expect(error.code).toBe(ErrorCode.InvalidParams);
    expect(error.message).toContain('mutually exclusive');
    expect(client.createBooking).not.toHaveBeenCalled();
  });

  it('refuses a percentage with a contradicting booking method', async () => {
    const client = mockClient();

    const error = await rejection(
      createAbsenceTool(client, { ...base, percentage: 20, booking_method_id: 3 }, {}),
    );

    expect(error.code).toBe(ErrorCode.InvalidParams);
    expect(error.message).toContain('booking_method_id 3');
  });

  it('refuses booking method 2 without a percentage', async () => {
    const client = mockClient();

    const error = await rejection(
      createAbsenceTool(client, { ...base, booking_method_id: 2, confirm: true }, {}),
    );

    expect(error.message).toContain('requires a percentage');
    expect(client.createBooking).not.toHaveBeenCalled();
  });

  it('refuses an overlap unless allow_overlap is passed', async () => {
    const existing = absence('900', CREATED);
    const client = mockClient({ listBookings: vi.fn().mockResolvedValue({ data: [existing] }) });

    const error = await rejection(
      createAbsenceTool(client, { ...base, percentage: 20, confirm: true }, {}),
    );
    expect(error.message).toContain('booking 900');
    expect(client.createBooking).not.toHaveBeenCalled();

    await createAbsenceTool(
      client,
      { ...base, percentage: 20, allow_overlap: true, confirm: true },
      {},
    );
    expect(client.createBooking).toHaveBeenCalledTimes(1);
  });

  it('refuses a percentage of a range the contract leaves free', async () => {
    const client = mockClient();

    await expect(
      createAbsenceTool(
        client,
        { ...base, date_from: '2026-10-03', date_to: '2026-10-04', percentage: 20 },
        {},
      ),
    ).rejects.toThrow(/no working days/);
  });
});

describe('listAbsencesTool shows percentage absences', () => {
  it('names the percentage next to working days and total', async () => {
    const client = mockClient({
      listBookings: vi.fn().mockResolvedValue({ data: [absence('1', CREATED)] }),
    });

    const result = await listAbsencesTool(client, {}, {});

    expect(result.content[0].text).toContain(
      '2026-10-01 to 2026-10-31 · 20% · 22 working day(s) · 28h 14m',
    );
  });

  it('ignores a left-over percentage on a booking written in hours', async () => {
    const stale = absence('2', { booking_method_id: 3, percentage: 20, total_time: 1920 });
    const client = mockClient({ listBookings: vi.fn().mockResolvedValue({ data: [stale] }) });

    const result = await listAbsencesTool(client, {}, {});

    expect(result.content[0].text).not.toContain('20%');
  });
});
