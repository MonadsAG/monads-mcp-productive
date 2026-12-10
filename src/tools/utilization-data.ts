/**
 * Productive API adapter of `get_utilization`: who is reported on, and every
 * booking and time entry of those people in the window.
 *
 * Three sweeps for the whole team instead of calls per person -- people, time
 * entries, bookings -- each paged through `collectPages`, which deduplicates by
 * id and carries `meta.total_count` out so a lost row becomes a warning rather
 * than a quietly short total. No arithmetic here: that is api/utilization.ts.
 */
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import type { ProductiveAPIClient } from '../api/client.js';
import type {
  ProductiveBooking,
  ProductiveIncludedResource,
  ProductivePerson,
  ProductiveTimeEntry,
} from '../api/types.js';
import { collectPages, type CollectedPages } from '../api/invoice-time-entries.js';
import { MAX_PAGE_SIZE, remoteWorkEventIds } from '../api/bookings-client.js';
import { parseAvailabilities } from '../api/capacity.js';
import { effectiveSlices, type PersonFacts } from '../api/utilization.js';
import type { Period } from '../api/utilization-periods.js';
import type { WarningCode } from './utilization-schema.js';

/** Page ceilings: 5000 time entries / 2000 bookings / 1000 people per call. */
const MAX_ENTRY_PAGES = 25;
const MAX_BOOKING_PAGES = 10;
const MAX_PEOPLE_PAGES = 5;

export interface Warning {
  code: WarningCode;
  message: string;
}

export interface Audience {
  /** Restrict to these person ids, or null for every visible employee. */
  ids: string[] | null;
  warnings: Warning[];
}

export interface UtilizationData {
  people: PersonFacts[];
  entriesByPerson: Map<string, ProductiveTimeEntry[]>;
  bookingsByPerson: Map<string, ProductiveBooking[]>;
  remoteEventIds: Set<string>;
  truncated: boolean;
  warnings: Warning[];
}

/**
 * Productive permissions that let somebody read every colleague's figures:
 * all time entries and all absences, plus all project bookings for the
 * forecast. Read from the caller's role by Productive itself -- nothing to
 * configure. The "restricted" variants (only some projects or subordinates)
 * do not qualify: a partial view would report the rest at 0 %.
 */
export const TEAM_VIEW_PERMISSIONS = ['time_entries_view_all', 'time_off_bookings_view_all'];
export const FORECAST_PERMISSIONS = ['service_bookings_view_all'];

/**
 * Whose rows the caller may see.
 *
 * The caller's own token already limits what Productive returns, but a regular
 * user still sees colleagues as people while seeing none of their time -- they
 * would show up at 0 % utilization. So unless the caller holds the team-view
 * permissions in Productive, the report covers the caller alone.
 */
export async function resolveAudience(
  client: ProductiveAPIClient,
  callerId: string | undefined,
  requested: string[] | undefined,
  includeForecast: boolean,
): Promise<Audience> {
  if (!callerId) {
    throw new McpError(
      ErrorCode.InvalidRequest,
      'get_utilization needs to know who is calling (PRODUCTIVE_USER_ID could not be resolved), because it decides whose rows may be shown.',
    );
  }
  const needed = includeForecast
    ? [...TEAM_VIEW_PERMISSIONS, ...FORECAST_PERMISSIONS]
    : TEAM_VIEW_PERMISSIONS;
  if (await client.personHasPermissions(callerId, needed)) {
    return { ids: requested && requested.length > 0 ? requested : null, warnings: [] };
  }

  const warnings: Warning[] = [
    {
      code: 'restricted_to_caller',
      message: `Only the caller's own row is reported: their Productive role lacks ${needed.join(' + ')}, so colleagues' figures would be incomplete.`,
    },
  ];
  if (requested && requested.length > 0 && !requested.includes(callerId)) {
    return { ids: [], warnings };
  }
  return { ids: [callerId], warnings };
}

function personName(person: ProductivePerson): string {
  const first =
    typeof person.attributes.first_name === 'string' ? person.attributes.first_name : '';
  const last = typeof person.attributes.last_name === 'string' ? person.attributes.last_name : '';
  return `${first} ${last}`.trim() || `Person ${person.id}`;
}

function subsidiaryName(
  person: ProductivePerson,
  included: ProductiveIncludedResource[],
): string | null {
  const ref = person.relationships?.subsidiary?.data as { id?: string } | null | undefined;
  if (!ref?.id) return null;
  const found = included.find((r) => r.type === 'subsidiaries' && r.id === ref.id);
  const name: unknown = found?.attributes?.name;
  return typeof name === 'string' ? name : null;
}

/**
 * Employees to report on: HR type 1, not a placeholder, and not gone before
 * the window starts. Somebody who left during the window stays in -- their
 * pattern is cut at the exit date, so the capacity is pro-rated.
 */
function toPersonFacts(
  people: ProductivePerson[],
  included: ProductiveIncludedResource[],
  window: Period,
): PersonFacts[] {
  return people
    .filter((p) => p.attributes.hrm_type_id === 1 && p.attributes.placeholder !== true)
    .filter((p) => {
      const gone = p.attributes.deactivated_at;
      return !gone || String(gone).slice(0, 10) >= window.start;
    })
    .map((p) => {
      const gone = p.attributes.deactivated_at;
      const title = p.attributes.title;
      return {
        id: p.id,
        name: personName(p),
        role: typeof title === 'string' && title.trim() !== '' ? title : null,
        company: subsidiaryName(p, included),
        slices: effectiveSlices(
          parseAvailabilities(p.attributes.availabilities),
          gone ? String(gone).slice(0, 10) : null,
        ),
      };
    });
}

function byPerson<T extends ProductiveBooking | ProductiveTimeEntry>(rows: T[]): Map<string, T[]> {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    const id = row.relationships?.person?.data?.id;
    if (!id) continue;
    const list = map.get(id);
    if (list) list.push(row);
    else map.set(id, [row]);
  }
  return map;
}

/** Warnings for a sweep that hit its page ceiling or lost rows on the way. */
function sweepWarnings<T>(what: string, sweep: CollectedPages<T>): Warning[] {
  if (sweep.truncated) {
    return [
      {
        code: 'truncated',
        message: `Not every ${what} could be read (page ceiling reached); all figures are partial. Narrow the range or the people.`,
      },
    ];
  }
  if (typeof sweep.expected === 'number' && sweep.expected !== sweep.rows.length) {
    return [
      {
        code: 'count_mismatch',
        message: `Productive reported ${sweep.expected} ${what}s but ${sweep.rows.length} were read; a page boundary moved during the read. Run again.`,
      },
    ];
  }
  return [];
}

async function fetchPeople(
  client: ProductiveAPIClient,
  ids: string[] | null,
  window: Period,
): Promise<{ people: PersonFacts[]; sweep: CollectedPages<ProductivePerson> }> {
  const sweep = await collectPages<ProductivePerson>(
    (page) => client.listEmployees({ ids: ids ?? undefined, limit: MAX_PAGE_SIZE, page }),
    MAX_PEOPLE_PAGES,
    MAX_PAGE_SIZE,
  );
  return { people: toPersonFacts(sweep.rows, sweep.included, window), sweep };
}

function fetchEntries(
  client: ProductiveAPIClient,
  personFilter: string,
  window: Period,
): Promise<CollectedPages<ProductiveTimeEntry>> {
  return collectPages<ProductiveTimeEntry>(
    (page) =>
      client.listTimeEntries({
        after: window.start,
        before: window.end,
        person_id: personFilter,
        // The only sort /time_entries accepts; not unique, hence the count check.
        sort: 'date',
        limit: MAX_PAGE_SIZE,
        page,
      }),
    MAX_ENTRY_PAGES,
    MAX_PAGE_SIZE,
  );
}

function fetchBookings(
  client: ProductiveAPIClient,
  personFilter: string,
  window: Period,
): Promise<CollectedPages<ProductiveBooking>> {
  // The date filters match on overlap, so a booking reaching into the window
  // from outside comes back too; the domain pro-rates it onto each period.
  return collectPages<ProductiveBooking>(
    (page) =>
      client.listBookings({
        after: window.start,
        before: window.end,
        person_id: personFilter,
        sort: 'started_on',
        limit: MAX_PAGE_SIZE,
        page,
      }),
    MAX_BOOKING_PAGES,
    MAX_PAGE_SIZE,
  );
}

/** A fresh empty result -- a factory, so no two calls share mutable maps. */
function noData(warnings: Warning[] = []): UtilizationData {
  return {
    people: [],
    entriesByPerson: new Map(),
    bookingsByPerson: new Map(),
    remoteEventIds: new Set(),
    truncated: false,
    warnings,
  };
}

/** Everything the report needs, in three sweeps. */
export async function gatherUtilizationData(
  client: ProductiveAPIClient,
  audience: Audience,
  window: Period,
): Promise<UtilizationData> {
  if (audience.ids !== null && audience.ids.length === 0) return noData();

  const { people, sweep: peopleSweep } = await fetchPeople(client, audience.ids, window);
  if (people.length === 0) return noData(sweepWarnings('person', peopleSweep));

  const personFilter = people.map((p) => p.id).join(',');
  const [entries, bookings] = await Promise.all([
    fetchEntries(client, personFilter, window),
    fetchBookings(client, personFilter, window),
  ]);

  return {
    people,
    entriesByPerson: byPerson(entries.rows),
    bookingsByPerson: byPerson(bookings.rows),
    remoteEventIds: remoteWorkEventIds(bookings.included),
    truncated: peopleSweep.truncated || entries.truncated || bookings.truncated,
    warnings: [
      ...sweepWarnings('person', peopleSweep),
      ...sweepWarnings('time entry', entries),
      ...sweepWarnings('booking', bookings),
    ],
  };
}
