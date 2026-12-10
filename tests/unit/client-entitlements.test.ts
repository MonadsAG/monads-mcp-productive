import { describe, it, expect, vi, afterEach } from 'vitest';
import { ProductiveAPIClient } from '../../src/api/client.js';
import type { Config } from '../../src/config/index.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeClient(fetchImpl: typeof fetch): ProductiveAPIClient {
  const config = {
    PRODUCTIVE_API_TOKEN: 'token',
    PRODUCTIVE_ORG_ID: 'org',
    PRODUCTIVE_API_BASE_URL: 'https://api.productive.io/api/v2/',
  } as unknown as Config;
  const client = new ProductiveAPIClient(config);
  vi.stubGlobal('fetch', fetchImpl);
  return client;
}

const ok = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/vnd.api+json' },
  });

const ENT = {
  id: '9',
  type: 'entitlements',
  attributes: {
    start_date: '2027-01-01',
    end_date: '2027-12-31',
    allocated: '10.0',
    used: '0.0',
    pending: '0.0',
    note: null,
  },
};

describe('ProductiveAPIClient entitlement methods', () => {
  it('listEntitlements sends the filters on the real URL', async () => {
    const fetchMock = vi.fn().mockResolvedValue(ok({ data: [] }));
    await makeClient(fetchMock).listEntitlements({ person_id: '7,8', date: '2026-06-01' });
    const url = fetchMock.mock.calls[0][0] as string;
    expect(url).toContain('/entitlements?');
    expect(url).toContain('include=event%2Cperson');
    expect(url).toContain('filter%5Bperson_id%5D=7%2C8');
    expect(url).toContain('filter%5Bdate%5D=2026-06-01');
  });

  it('createEntitlement posts person as relationship and event_id as attribute', async () => {
    const fetchMock = vi.fn().mockResolvedValue(ok({ data: ENT }, 201));
    await makeClient(fetchMock).createEntitlement({
      data: {
        type: 'entitlements',
        attributes: {
          start_date: '2027-01-01',
          end_date: '2027-12-31',
          allocated: 10,
          event_id: 1,
        },
        relationships: { person: { data: { type: 'people', id: '7' } } },
      },
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('POST');
    expect(url).toContain('/entitlements?include=event,person');
    const body = JSON.parse(init.body as string);
    expect(body.data.attributes.event_id).toBe(1);
    expect(body.data.relationships.person.data.id).toBe('7');
  });

  it('updateEntitlement patches only the given attributes', async () => {
    const fetchMock = vi.fn().mockResolvedValue(ok({ data: ENT }));
    await makeClient(fetchMock).updateEntitlement('9', {
      data: { type: 'entitlements', attributes: { allocated: 12.5 } },
    });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('PATCH');
    expect(url).toContain('/entitlements/9?');
    expect(JSON.parse(init.body as string)).toEqual({
      data: { type: 'entitlements', attributes: { allocated: 12.5 } },
    });
  });
});
