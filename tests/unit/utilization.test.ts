import { describe, it, expect } from 'vitest';
import type { ProductiveBooking, ProductiveTimeEntry } from '../../src/api/types.js';
import type { AvailabilitySlice } from '../../src/api/capacity.js';
import {
  computeRow,
  effectiveSlices,
  entryOrExitInPeriod,
  ratio,
  toHours,
  type PersonFacts,
  type UtilizationSettings,
} from '../../src/api/utilization.js';
import {
  dateInTimeZone,
  splitPeriods,
  timestampInTimeZone,
} from '../../src/api/utilization-periods.js';

/**
 * November 2026 has 21 weekdays (the 1st is a Sunday), so a full-timer on
 * 8 h/day is contracted for 168 h. Every expected figure below is counted by
 * hand from that calendar, not derived from the code under test.
 */
const NOVEMBER = { start: '2026-11-01', end: '2026-11-30' };
const DECEMBER = { start: '2026-12-01', end: '2026-12-31' };

const HOLIDAY_EVENT = '136900';
const VACATION_EVENT = '133714';
const REMOTE_EVENT = '197696';
const ABSENCE_SERVICE = '555';

function weekly(mon: number, tue: number, wed: number, thu: number, fri: number): number[] {
  const week = [mon, tue, wed, thu, fri, 0, 0];
  return [...week, ...week];
}

function slice(
  pattern: number[],
  from = '2020-01-01',
  to: string | null = null,
): AvailabilitySlice {
  return { from, to, pattern };
}

function person(slices: AvailabilitySlice[]): PersonFacts {
  return { id: '1', name: 'Test Person', role: 'Consultant', company: 'Monads', slices };
}

const FULL_TIME = [slice(weekly(8, 8, 8, 8, 8))];

function settings(overrides: Partial<UtilizationSettings> = {}): UtilizationSettings {
  return {
    holidayEventIds: new Set([HOLIDAY_EVENT]),
    absenceServiceIds: new Set([ABSENCE_SERVICE]),
    remoteEventIds: new Set([REMOTE_EVENT]),
    today: '2026-12-10',
    includeForecast: false,
    ...overrides,
  };
}

function absence(
  eventId: string,
  from: string,
  to: string,
  totalTime: number,
  extra: Partial<ProductiveBooking['attributes']> = {},
): ProductiveBooking {
  return {
    id: `${eventId}-${from}`,
    type: 'bookings',
    attributes: { started_on: from, ended_on: to, total_time: totalTime, approved: true, ...extra },
    relationships: { event: { data: { id: eventId, type: 'events' } }, service: { data: null } },
  };
}

function projectBooking(from: string, to: string, hoursPerDay: number): ProductiveBooking {
  return {
    id: `p-${from}`,
    type: 'bookings',
    attributes: { started_on: from, ended_on: to, hours: hoursPerDay, approved: true },
    relationships: { service: { data: { id: '77', type: 'services' } }, event: { data: null } },
  };
}

let entryId = 0;
function entry(
  date: string,
  minutes: number,
  billable: number,
  serviceId = '42',
): ProductiveTimeEntry {
  entryId += 1;
  return {
    id: String(entryId),
    type: 'time_entries',
    attributes: {
      date,
      time: minutes,
      billable_time: billable,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-01T00:00:00Z',
    },
    relationships: { service: { data: { id: serviceId, type: 'services' } } },
  };
}

describe('splitPeriods', () => {
  it('returns the whole window as one period when grouping by person', () => {
    expect(splitPeriods('2026-11-01', '2026-12-31', 'person', 'month')).toEqual([
      { start: '2026-11-01', end: '2026-12-31' },
    ]);
  });

  it('cuts at month ends and clips the first and last month to the window', () => {
    expect(splitPeriods('2026-10-15', '2026-12-05', 'person_period', 'month')).toEqual([
      { start: '2026-10-15', end: '2026-10-31' },
      { start: '2026-11-01', end: '2026-11-30' },
      { start: '2026-12-01', end: '2026-12-05' },
    ]);
  });

  it('cuts at ISO week ends (Sunday) and starts a short first week mid-week', () => {
    // 2026-11-04 is a Wednesday; that week ends on Sunday 2026-11-08.
    expect(splitPeriods('2026-11-04', '2026-11-18', 'person_period', 'week')).toEqual([
      { start: '2026-11-04', end: '2026-11-08' },
      { start: '2026-11-09', end: '2026-11-15' },
      { start: '2026-11-16', end: '2026-11-18' },
    ]);
  });

  it('handles a year boundary', () => {
    expect(splitPeriods('2026-12-28', '2027-01-05', 'person_period', 'week')).toEqual([
      { start: '2026-12-28', end: '2027-01-03' },
      { start: '2027-01-04', end: '2027-01-05' },
    ]);
  });
});

describe('time zone helpers', () => {
  it('reads "today" in Zurich, not in UTC', () => {
    // 23:30 UTC on 31 Dec is already New Year in Zurich (UTC+1).
    expect(dateInTimeZone(new Date('2026-12-31T23:30:00Z'), 'Europe/Zurich')).toBe('2027-01-01');
  });

  it('formats generated_at with the zone offset, winter and summer', () => {
    expect(timestampInTimeZone(new Date('2026-12-10T18:00:00Z'), 'Europe/Zurich')).toBe(
      '2026-12-10T19:00:00+01:00',
    );
    expect(timestampInTimeZone(new Date('2026-07-01T10:15:30Z'), 'Europe/Zurich')).toBe(
      '2026-07-01T12:15:30+02:00',
    );
  });
});

describe('helpers', () => {
  it('ratio refuses a zero or unknown denominator instead of dividing', () => {
    expect(ratio(10, 0)).toBeNull();
    expect(ratio(10, null)).toBeNull();
    expect(ratio(1, 3)).toBe(1 / 3);
  });

  it('toHours keeps four decimals', () => {
    expect(toHours(7)).toBe(0.1167);
    expect(toHours(90)).toBe(1.5);
  });

  it('effectiveSlices cuts an open-ended pattern at the exit date', () => {
    const cut = effectiveSlices(
      [slice(weekly(8, 8, 8, 8, 8), '2020-01-01'), slice(weekly(4, 4, 4, 4, 4), '2027-01-01')],
      '2026-11-13',
    );
    expect(cut).toEqual([{ from: '2020-01-01', to: '2026-11-13', pattern: weekly(8, 8, 8, 8, 8) }]);
  });

  it('entryOrExitInPeriod sees a start or end inside the period, not outside it', () => {
    expect(entryOrExitInPeriod([slice(weekly(8, 8, 8, 8, 8), '2026-11-16')], NOVEMBER)).toBe(true);
    expect(entryOrExitInPeriod([slice(weekly(8, 8, 8, 8, 8), '2026-10-01')], NOVEMBER)).toBe(false);
    expect(
      entryOrExitInPeriod([slice(weekly(8, 8, 8, 8, 8), '2020-01-01', '2026-11-13')], NOVEMBER),
    ).toBe(true);
  });
});

describe('computeRow: capacity', () => {
  it('full-time November: 21 weekdays x 8 h = 168 h gross and net', () => {
    const row = computeRow(person(FULL_TIME), NOVEMBER, { bookings: [], entries: [] }, settings());
    expect(row.capacity_gross_h).toBe(168);
    expect(row.capacity_net_h).toBe(168);
    expect(row.data_quality_flags).not.toContain('no_working_pattern');
  });

  it('AC4: 80 % as 6.4 h a day gives 134.4 h (21 x 6.4)', () => {
    const p = person([slice(weekly(6.4, 6.4, 6.4, 6.4, 6.4))]);
    const row = computeRow(p, NOVEMBER, { bookings: [], entries: [] }, settings());
    expect(row.capacity_gross_h).toBe(134.4);
  });

  it('AC4: 80 % as Mon-Thu 8 h counts the Mon-Thu days only (17 x 8 = 136 h)', () => {
    const p = person([slice(weekly(8, 8, 8, 8, 0))]);
    const row = computeRow(p, NOVEMBER, { bookings: [], entries: [] }, settings());
    expect(row.capacity_gross_h).toBe(136);
  });

  it('AC6: an entry on 16 Nov counts the 11 weekdays from then on, and is flagged', () => {
    const p = person([slice(weekly(8, 8, 8, 8, 8), '2026-11-16')]);
    const row = computeRow(p, NOVEMBER, { bookings: [], entries: [] }, settings());
    expect(row.capacity_gross_h).toBe(88);
    expect(row.data_quality_flags).toContain('entry_or_exit_in_period');
  });

  it('AC7: without a working pattern capacity is null, nothing is divided, and it is flagged', () => {
    const row = computeRow(
      person([]),
      NOVEMBER,
      { bookings: [], entries: [entry('2026-11-03', 480, 480)] },
      settings(),
    );
    expect(row.capacity_gross_h).toBeNull();
    expect(row.capacity_net_h).toBeNull();
    expect(row.utilization_total).toBeNull();
    expect(row.utilization_billable).toBeNull();
    expect(row.completeness).toBeNull();
    expect(row.booked_h).toBe(8);
    expect(row.data_quality_flags).toContain('no_working_pattern');
  });

  it('a 0 h pattern is implausible, not missing, and still divides by nothing', () => {
    const row = computeRow(
      person([slice(weekly(0, 0, 0, 0, 0))]),
      NOVEMBER,
      { bookings: [], entries: [] },
      settings(),
    );
    expect(row.capacity_gross_h).toBe(0);
    expect(row.utilization_total).toBeNull();
    expect(row.data_quality_flags).toEqual(['implausible_working_pattern']);
  });

  it('half an hour a week is under 10 % of full time and flagged as implausible', () => {
    const row = computeRow(
      person([slice(weekly(0.5, 0, 0, 0, 0))]),
      NOVEMBER,
      { bookings: [], entries: [] },
      settings(),
    );
    expect(row.data_quality_flags).toContain('implausible_working_pattern');
  });
});

describe('computeRow: holidays and absences', () => {
  it('AC5: a public holiday booked on 25 Dec reduces net capacity by its 8 h', () => {
    const row = computeRow(
      person(FULL_TIME),
      DECEMBER,
      { bookings: [absence(HOLIDAY_EVENT, '2026-12-25', '2026-12-25', 480)], entries: [] },
      settings(),
    );
    // December 2026: 23 weekdays.
    expect(row.capacity_gross_h).toBe(184);
    expect(row.holidays_h).toBe(8);
    expect(row.absence_h).toBe(0);
    expect(row.capacity_net_h).toBe(176);
  });

  it('a holiday that is not booked does not reduce capacity -- the calendar alone decides nothing', () => {
    const row = computeRow(person(FULL_TIME), DECEMBER, { bookings: [], entries: [] }, settings());
    expect(row.holidays_h).toBe(0);
    expect(row.capacity_net_h).toBe(184);
  });

  it('without configured holiday types a booked holiday counts as absence; net is the same', () => {
    const row = computeRow(
      person(FULL_TIME),
      DECEMBER,
      { bookings: [absence(HOLIDAY_EVENT, '2026-12-25', '2026-12-25', 480)], entries: [] },
      settings({ holidayEventIds: new Set() }),
    );
    expect(row.holidays_h).toBe(0);
    expect(row.absence_h).toBe(8);
    expect(row.capacity_net_h).toBe(176);
  });

  it('counts only the part of a vacation that falls inside the period', () => {
    // Mon 23 Nov - Fri 4 Dec: 10 weekdays, 80 h in total; 6 of them in November.
    const row = computeRow(
      person(FULL_TIME),
      NOVEMBER,
      { bookings: [absence(VACATION_EVENT, '2026-11-23', '2026-12-04', 4800)], entries: [] },
      settings(),
    );
    expect(row.absence_h).toBe(48);
    expect(row.capacity_net_h).toBe(120);
  });

  it('AC10: remote work does not reduce capacity', () => {
    const row = computeRow(
      person(FULL_TIME),
      NOVEMBER,
      { bookings: [absence(REMOTE_EVENT, '2026-11-02', '2026-11-06', 2400)], entries: [] },
      settings(),
    );
    expect(row.absence_h).toBe(0);
    expect(row.capacity_net_h).toBe(168);
  });

  it('a pending absence is not deducted but sets pending_absences', () => {
    const row = computeRow(
      person(FULL_TIME),
      NOVEMBER,
      {
        bookings: [absence(VACATION_EVENT, '2026-11-02', '2026-11-06', 2400, { approved: false })],
        entries: [],
      },
      settings(),
    );
    expect(row.absence_h).toBe(0);
    expect(row.data_quality_flags).toContain('pending_absences');
  });

  it('cancelled and rejected absences count for nothing and set no flag', () => {
    const row = computeRow(
      person(FULL_TIME),
      NOVEMBER,
      {
        bookings: [
          absence(VACATION_EVENT, '2026-11-02', '2026-11-06', 2400, { canceled: true }),
          absence(VACATION_EVENT, '2026-11-09', '2026-11-13', 2400, {
            approved: false,
            rejected: true,
          }),
        ],
        entries: [],
      },
      settings(),
    );
    expect(row.absence_h).toBe(0);
    expect(row.data_quality_flags).not.toContain('pending_absences');
  });

  it('AC11: time on an absence service moves from booked to absence and is flagged', () => {
    const row = computeRow(
      person(FULL_TIME),
      NOVEMBER,
      {
        bookings: [],
        entries: [entry('2026-11-03', 480, 0, ABSENCE_SERVICE), entry('2026-11-04', 480, 480)],
      },
      settings(),
    );
    expect(row.booked_h).toBe(8);
    expect(row.absence_h).toBe(8);
    expect(row.capacity_net_h).toBe(160);
    expect(row.data_quality_flags).toContain('absence_booked_as_time');
  });
});

describe('computeRow: time and ratios', () => {
  it('takes billable time from billable_time and derives the rest', () => {
    const row = computeRow(
      person(FULL_TIME),
      NOVEMBER,
      { bookings: [], entries: [entry('2026-11-02', 480, 360), entry('2026-11-03', 120, 0)] },
      settings(),
    );
    expect(row.booked_h).toBe(10);
    expect(row.billable_h).toBe(6);
    expect(row.nonbillable_h).toBe(4);
    expect(row.utilization_total).toBe(600 / (168 * 60));
    expect(row.utilization_billable).toBe(360 / (168 * 60));
  });

  it('reports billable above tracked as a negative non-billable share, not clamped', () => {
    // Rounding up: 50 tracked minutes billed as 60.
    const row = computeRow(
      person(FULL_TIME),
      NOVEMBER,
      { bookings: [], entries: [entry('2026-11-02', 50, 60)] },
      settings(),
    );
    expect(row.nonbillable_h).toBe(-0.1667);
  });

  it('ignores entries outside the period', () => {
    const row = computeRow(
      person(FULL_TIME),
      NOVEMBER,
      { bookings: [], entries: [entry('2026-10-31', 480, 480), entry('2026-12-01', 480, 480)] },
      settings(),
    );
    expect(row.booked_h).toBe(0);
  });

  it('completeness counts holidays and absences as covered time', () => {
    // 168 h gross: 8 h holiday + 40 h vacation + 120 h tracked = complete.
    const entries = Array.from({ length: 15 }, (_, i) =>
      entry(`2026-11-${String(10 + i).padStart(2, '0')}`, 480, 480),
    );
    const row = computeRow(
      person(FULL_TIME),
      NOVEMBER,
      {
        bookings: [
          absence(HOLIDAY_EVENT, '2026-11-02', '2026-11-02', 480),
          absence(VACATION_EVENT, '2026-11-03', '2026-11-09', 2400),
        ],
        entries,
      },
      settings(),
    );
    expect(row.completeness).toBe(1);
    expect(row.data_quality_flags).not.toContain('incomplete_timesheet');
  });

  it('flags an incomplete timesheet only once the period is over', () => {
    const activity = { bookings: [], entries: [entry('2026-12-01', 480, 480)] };
    const running = computeRow(person(FULL_TIME), DECEMBER, activity, settings());
    expect(running.data_quality_flags).not.toContain('incomplete_timesheet');

    const finished = computeRow(
      person(FULL_TIME),
      DECEMBER,
      activity,
      settings({ today: '2027-01-05' }),
    );
    expect(finished.data_quality_flags).toContain('incomplete_timesheet');
  });
});

describe('computeRow: forecast', () => {
  it('stays null unless asked for', () => {
    const row = computeRow(person(FULL_TIME), DECEMBER, { bookings: [], entries: [] }, settings());
    expect(row.forecast_booked_h).toBeNull();
    expect(row.forecast_utilization).toBeNull();
  });

  it('adds firm project bookings from today on to the time booked before today', () => {
    // today = Thu 10 Dec. Booked before: 2 x 8 h. Planned: 4 h/day on the
    // 16 weekdays from 10 Dec to 31 Dec = 64 h. An entry dated today counts as
    // actual, not as forecast-before-today, so the plan is not counted twice.
    const row = computeRow(
      person(FULL_TIME),
      DECEMBER,
      {
        bookings: [projectBooking('2026-12-01', '2026-12-31', 4)],
        entries: [
          entry('2026-12-01', 480, 480),
          entry('2026-12-02', 480, 480),
          entry('2026-12-10', 480, 480),
        ],
      },
      settings({ includeForecast: true }),
    );
    expect(row.booked_h).toBe(24);
    expect(row.forecast_booked_h).toBe(80);
    expect(row.forecast_utilization).toBe((80 * 60) / (184 * 60));
  });

  it('ignores tentative (draft) and cancelled project bookings', () => {
    const draft = { ...projectBooking('2026-12-14', '2026-12-18', 8) };
    draft.attributes = { ...draft.attributes, draft: true };
    const cancelled = { ...projectBooking('2026-12-21', '2026-12-23', 8) };
    cancelled.attributes = { ...cancelled.attributes, canceled: true };
    const row = computeRow(
      person(FULL_TIME),
      DECEMBER,
      { bookings: [draft, cancelled], entries: [] },
      settings({ includeForecast: true }),
    );
    expect(row.forecast_booked_h).toBe(0);
  });

  it('equals the actual figures for a period wholly in the past', () => {
    const row = computeRow(
      person(FULL_TIME),
      NOVEMBER,
      { bookings: [], entries: [entry('2026-11-02', 480, 480)] },
      settings({ includeForecast: true }),
    );
    expect(row.forecast_booked_h).toBe(8);
    expect(row.forecast_utilization).toBe(row.utilization_total);
  });
});
