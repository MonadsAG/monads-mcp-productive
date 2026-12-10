import { describe, it, expect, vi } from 'vitest';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { ProductiveAPIClient } from '../../src/api/client.js';
import type {
  ProductiveBooking,
  ProductivePerson,
  ProductiveResponse,
  ProductiveTimeEntry,
} from '../../src/api/types.js';
import {
  getUtilization,
  getUtilizationTool,
  getUtilizationDefinition,
} from '../../src/tools/utilization.js';
import { utilizationOutputSchema } from '../../src/tools/utilization-schema.js';

const NOW = new Date('2026-12-10T18:00:00Z');
const NOVEMBER = { date_from: '2026-11-01', date_to: '2026-11-30' };
const FULL_TIME = JSON.stringify([
  ['2020-01-01', null, [8, 8, 8, 8, 8, 0, 0, 8, 8, 8, 8, 8, 0, 0], 44853],
]);
/** What Productive resolves from a partner's role: all time, absences and bookings. */
const PARTNER = {
  permissions: ['time_entries_view_all', 'time_off_bookings_view_all', 'service_bookings_view_all'],
};
const STAFF = ['time_entries_manage_self', 'time_off_bookings_view_self'];

function person(
  id: string,
  first: string,
  attrs: Partial<ProductivePerson['attributes']> = {},
): ProductivePerson {
  return {
    id,
    type: 'people',
    attributes: {
      email: `${first.toLowerCase()}@example.com`,
      first_name: first,
      last_name: 'Muster',
      created_at: '2020-01-01T00:00:00Z',
      availabilities: FULL_TIME,
      hrm_type_id: 1,
      placeholder: false,
      permissions: STAFF,
      deactivated_at: null,
      ...attrs,
    },
    relationships: { subsidiary: { data: { id: '45560', type: 'subsidiaries' } } },
  };
}

function entry(id: string, personId: string, date: string, minutes: number): ProductiveTimeEntry {
  return {
    id,
    type: 'time_entries',
    attributes: {
      date,
      time: minutes,
      billable_time: minutes,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    },
    relationships: {
      person: { data: { id: personId, type: 'people' } },
      service: { data: { id: '42', type: 'services' } },
    },
  };
}

function page<T>(rows: T[], total = rows.length, included: unknown[] = []): ProductiveResponse<T> {
  return {
    data: rows,
    included,
    meta: { total_count: total, total_pages: Math.max(1, Math.ceil(total / 200)) },
  } as unknown as ProductiveResponse<T>;
}

const SUBSIDIARY = { id: '45560', type: 'subsidiaries', attributes: { name: 'Monads' } };

interface Fixture {
  people: ProductivePerson[];
  entries?: ProductiveTimeEntry[];
  bookings?: ProductiveBooking[];
}

function client(fixture: Fixture) {
  const entries = fixture.entries ?? [];
  const mock = {
    // Mirrors filter[id] + filter[permissions]: true only when every slug is held.
    personHasPermissions: vi.fn(async (id: string, slugs: string[]) => {
      const held: string[] = fixture.people.find((p) => p.id === id)?.attributes.permissions ?? [];
      return slugs.every((slug) => held.includes(slug));
    }),
    listEmployees: vi.fn(async (params: { ids?: string[] }) => {
      // Mirrors the server: hrm_type_id=1 and the optional id filter.
      const rows = fixture.people.filter(
        (p) => p.attributes.hrm_type_id === 1 && (!params.ids || params.ids.includes(p.id)),
      );
      return page(rows, rows.length, [SUBSIDIARY]);
    }),
    listTimeEntries: vi.fn(async (params: { page?: number }) => {
      const pageNo = params.page ?? 1;
      return page(entries.slice((pageNo - 1) * 200, pageNo * 200), entries.length);
    }),
    listBookings: vi.fn(async () => page(fixture.bookings ?? [])),
  };
  return mock as typeof mock & ProductiveAPIClient;
}

const partnerConfig = { PRODUCTIVE_USER_ID: '1' };

describe('get_utilization: output contract', () => {
  it('AC1: the result validates against the published output schema', async () => {
    const c = client({
      people: [person('1', 'Anna', { ...PARTNER, title: 'Partner' }), person('2', 'Ben')],
      entries: [entry('e1', '2', '2026-11-03', 480)],
    });
    const result = await getUtilization(c, NOVEMBER, partnerConfig, NOW);

    const validate = new AjvJsonSchemaValidator().getValidator(utilizationOutputSchema);
    const verdict = validate(result);
    expect(verdict.errorMessage).toBeUndefined();
    expect(verdict.valid).toBe(true);
    expect(getUtilizationDefinition.outputSchema).toBe(utilizationOutputSchema);
  });

  it('returns structuredContent and the same JSON as text', async () => {
    const c = client({ people: [person('1', 'Anna', PARTNER)] });
    const out = await getUtilizationTool(c, NOVEMBER, partnerConfig);
    expect(out.structuredContent).toBeDefined();
    expect(JSON.parse(out.content[0].text)).toEqual(out.structuredContent);
  });

  it('fills meta and sorts rows by name, deterministically', async () => {
    const c = client({
      people: [person('3', 'Zora'), person('1', 'Anna', PARTNER), person('2', 'Ben')],
    });
    const result = await getUtilization(c, NOVEMBER, partnerConfig, NOW);
    expect(result.rows.map((r) => r.person_name)).toEqual([
      'Anna Muster',
      'Ben Muster',
      'Zora Muster',
    ]);
    expect(result.meta).toMatchObject({
      schema_version: '1.0',
      date_from: '2026-11-01',
      date_to: '2026-11-30',
      generated_at: '2026-12-10T19:00:00+01:00',
      timezone: 'Europe/Zurich',
      truncated: false,
      warnings: [],
    });
    expect(result.rows[0].company).toBe('Monads');
    expect(await getUtilization(c, NOVEMBER, partnerConfig, NOW)).toEqual(result);
  });

  it('person_period by month yields one row per person and month', async () => {
    const c = client({ people: [person('1', 'Anna', PARTNER)] });
    const result = await getUtilization(
      c,
      { date_from: '2026-10-01', date_to: '2026-11-30', group_by: 'person_period' },
      partnerConfig,
      NOW,
    );
    expect(result.rows.map((r) => [r.period_start, r.period_end])).toEqual([
      ['2026-10-01', '2026-10-31'],
      ['2026-11-01', '2026-11-30'],
    ]);
  });
});

describe('get_utilization: who is reported on', () => {
  it('AC8: placeholders and contacts never appear', async () => {
    const c = client({
      people: [
        person('1', 'Anna', PARTNER),
        person('2', 'Berater', { hrm_type_id: null, placeholder: true }),
        person('3', 'Kunde', { hrm_type_id: 2 }),
        // A placeholder that somehow carries HR type 1 is still left out.
        person('4', 'Entwickler', { placeholder: true }),
      ],
    });
    const result = await getUtilization(c, NOVEMBER, partnerConfig, NOW);
    expect(result.rows.map((r) => r.person_id)).toEqual(['1']);
  });

  it('keeps somebody who left during the window, pro-rated; drops who left before', async () => {
    const c = client({
      people: [
        person('1', 'Anna', PARTNER),
        person('2', 'Ben', { deactivated_at: '2026-11-13T17:00:00.000+01:00' }),
        person('3', 'Cleo', { deactivated_at: '2026-10-15T17:00:00.000+02:00' }),
      ],
    });
    const result = await getUtilization(c, NOVEMBER, partnerConfig, NOW);
    const ben = result.rows.find((r) => r.person_id === '2');
    expect(result.rows.map((r) => r.person_id)).toEqual(['1', '2']);
    // 2-13 Nov: 10 weekdays.
    expect(ben?.capacity_gross_h).toBe(80);
    expect(ben?.data_quality_flags).toContain('entry_or_exit_in_period');
  });

  it('AC9: a caller without a team-view role gets only their own row', async () => {
    const c = client({
      people: [person('1', 'Anna', PARTNER), person('2', 'Ben')],
    });
    const result = await getUtilization(
      c,
      NOVEMBER,
      { ...partnerConfig, PRODUCTIVE_USER_ID: '2' },
      NOW,
    );
    expect(result.rows.map((r) => r.person_id)).toEqual(['2']);
    expect(result.meta.warnings.map((w) => w.code)).toContain('restricted_to_caller');
    expect(c.listEmployees).toHaveBeenCalledWith(expect.objectContaining({ ids: ['2'] }));
  });

  it('AC9: asking for somebody else without the role returns no rows and fetches nothing', async () => {
    const c = client({
      people: [person('1', 'Anna', PARTNER), person('2', 'Ben')],
    });
    const result = await getUtilization(
      c,
      { ...NOVEMBER, person_ids: ['1'] },
      { ...partnerConfig, PRODUCTIVE_USER_ID: '2' },
      NOW,
    );
    expect(result.rows).toEqual([]);
    expect(c.listTimeEntries).not.toHaveBeenCalled();
  });

  it('a role that may see absences but not all time entries is restricted', async () => {
    // Like "Manager (with restricted access)" in the sandbox.
    const c = client({
      people: [
        person('1', 'Anna', { permissions: ['time_off_bookings_view_all'] }),
        person('2', 'Ben'),
      ],
    });
    const result = await getUtilization(c, NOVEMBER, partnerConfig, NOW);
    expect(result.rows.map((r) => r.person_id)).toEqual(['1']);
    expect(c.personHasPermissions).toHaveBeenCalledWith('1', [
      'time_entries_view_all',
      'time_off_bookings_view_all',
    ]);
  });

  it('the forecast additionally needs all project bookings', async () => {
    const c = client({
      people: [
        person('1', 'Anna', {
          permissions: ['time_entries_view_all', 'time_off_bookings_view_all'],
        }),
        person('2', 'Ben'),
      ],
    });
    const plain = await getUtilization(c, NOVEMBER, partnerConfig, NOW);
    expect(plain.rows).toHaveLength(2);
    const forecast = await getUtilization(
      c,
      { ...NOVEMBER, include_forecast: true },
      partnerConfig,
      NOW,
    );
    expect(forecast.rows.map((r) => r.person_id)).toEqual(['1']);
    expect(forecast.meta.warnings[0].message).toContain('service_bookings_view_all');
  });

  it('refuses to run when the caller is unknown', async () => {
    const c = client({ people: [person('1', 'Anna')] });
    await expect(getUtilization(c, NOVEMBER, {}, NOW)).rejects.toThrow(/who is calling/);
  });

  it('person_ids narrows the team view server-side', async () => {
    const c = client({
      people: [person('1', 'Anna', PARTNER), person('2', 'Ben')],
    });
    const result = await getUtilization(c, { ...NOVEMBER, person_ids: ['2'] }, partnerConfig, NOW);
    expect(result.rows.map((r) => r.person_id)).toEqual(['2']);
    expect(c.listEmployees).toHaveBeenCalledWith(expect.objectContaining({ ids: ['2'] }));
  });
});

describe('get_utilization: completeness of the data', () => {
  it('AC12: a month with more than 200 entries is read completely', async () => {
    // 21 weekdays x 12 entries of 40 min = 252 entries = 168 h.
    const entries: ProductiveTimeEntry[] = [];
    for (let day = 1; day <= 30; day += 1) {
      const date = `2026-11-${String(day).padStart(2, '0')}`;
      const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
      if (weekday === 0 || weekday === 6) continue;
      for (let i = 0; i < 12; i += 1) entries.push(entry(`${date}-${i}`, '1', date, 40));
    }
    const c = client({ people: [person('1', 'Anna', PARTNER)], entries });
    const result = await getUtilization(c, NOVEMBER, partnerConfig, NOW);

    expect(entries).toHaveLength(252);
    expect(c.listTimeEntries).toHaveBeenCalledTimes(2);
    expect(result.rows[0].booked_h).toBe(168);
    expect(result.rows[0].utilization_total).toBe(1);
    expect(result.meta.truncated).toBe(false);
  });

  it('warns when the rows read do not add up to the count Productive reported', async () => {
    const c = client({ people: [person('1', 'Anna', PARTNER)] });
    c.listTimeEntries.mockResolvedValue(page([entry('e1', '1', '2026-11-03', 60)], 2));
    const result = await getUtilization(c, NOVEMBER, partnerConfig, NOW);
    expect(result.meta.warnings.map((w) => w.code)).toContain('count_mismatch');
  });
});

describe('get_utilization: input', () => {
  const c = client({ people: [person('1', 'Anna', PARTNER)] });

  it.each([
    [{ date_from: '2026-11-30', date_to: '2026-11-01' }, /before date_from/],
    [{ date_from: '2026-02-30', date_to: '2026-03-01' }, /not a calendar date/],
    [{ date_from: '01.11.2026', date_to: '2026-11-30' }, /YYYY-MM-DD/],
    [{ date_from: '2025-01-01', date_to: '2026-12-31' }, /at most 366/],
  ])('rejects %j', async (args, message) => {
    await expect(getUtilization(c, args, partnerConfig, NOW)).rejects.toThrow(message);
  });

  it('accepts person_ids as a comma-separated string', async () => {
    const result = await getUtilization(c, { ...NOVEMBER, person_ids: '1' }, partnerConfig, NOW);
    expect(result.rows).toHaveLength(1);
  });
});
