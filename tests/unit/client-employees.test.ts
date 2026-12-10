import { describe, it, expect, vi, afterEach } from 'vitest';
import { ProductiveAPIClient } from '../../src/api/client.js';
import type { Config } from '../../src/config/index.js';

/**
 * listEmployees is what keeps contacts and placeholders out of get_utilization,
 * so its real query string is pinned here -- a mocked client method would not
 * notice a wrong filter key (see the CLAUDE.md gotcha on tool-level tests).
 */
afterEach(() => {
  vi.unstubAllGlobals();
});

function makeClient(fetchImpl: typeof fetch): ProductiveAPIClient {
  const config = {
    PRODUCTIVE_API_TOKEN: 'token',
    PRODUCTIVE_ORG_ID: 'org',
    PRODUCTIVE_API_BASE_URL: 'https://api.productive.io/api/v2/',
  } as unknown as Config;
  vi.stubGlobal('fetch', fetchImpl);
  return new ProductiveAPIClient(config);
}

function okResponse(): Response {
  return new Response(JSON.stringify({ data: [] }), {
    status: 200,
    headers: { 'Content-Type': 'application/vnd.api+json' },
  });
}

describe('ProductiveAPIClient.listEmployees', () => {
  it('filters on hrm_type_id=1, sideloads the subsidiary and sets no status filter', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    await makeClient(fetchMock).listEmployees({ limit: 200, page: 2 });

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname).toBe('/api/v2/people');
    expect(url.searchParams.get('filter[hrm_type_id]')).toBe('1');
    expect(url.searchParams.get('include')).toBe('subsidiary');
    expect(url.searchParams.get('page[size]')).toBe('200');
    expect(url.searchParams.get('page[number]')).toBe('2');
    // People who left during the report window still have hours in it.
    expect(url.searchParams.has('filter[status]')).toBe(false);
    expect(url.searchParams.has('filter[id]')).toBe(false);
  });

  it('narrows to the given ids as one comma-separated filter[id]', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    await makeClient(fetchMock).listEmployees({ ids: ['890553', '906525'] });

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.searchParams.get('filter[id]')).toBe('890553,906525');
  });
});

describe('ProductiveAPIClient.personHasPermissions', () => {
  it('asks /people for the one id with every slug in one filter[permissions]', async () => {
    const fetchMock = vi.fn().mockResolvedValue(okResponse());
    await makeClient(fetchMock).personHasPermissions('890553', [
      'time_entries_view_all',
      'time_off_bookings_view_all',
    ]);

    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.pathname).toBe('/api/v2/people');
    expect(url.searchParams.get('filter[id]')).toBe('890553');
    expect(url.searchParams.get('filter[permissions]')).toBe(
      'time_entries_view_all,time_off_bookings_view_all',
    );
  });

  it('is true only when that very person comes back', async () => {
    const hit = new Response(JSON.stringify({ data: [{ id: '890553', type: 'people' }] }), {
      status: 200,
    });
    expect(
      await makeClient(vi.fn().mockResolvedValue(hit)).personHasPermissions('890553', ['x']),
    ).toBe(true);
    expect(
      await makeClient(vi.fn().mockResolvedValue(okResponse())).personHasPermissions('890553', [
        'x',
      ]),
    ).toBe(false);
  });
});
