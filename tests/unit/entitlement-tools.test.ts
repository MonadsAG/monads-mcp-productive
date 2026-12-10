import { describe, it, expect, vi } from 'vitest';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import type { ProductiveAPIClient } from '../../src/api/client.js';
import type { ProductiveEntitlement } from '../../src/api/types.js';
import {
  createEntitlementTool,
  listEntitlementsTool,
  updateEntitlementTool,
} from '../../src/tools/entitlements.js';

const VACATION = {
  id: '1',
  type: 'events',
  attributes: { name: 'Vacation', limitation_type_id: 2 },
};
const SICK = { id: '2', type: 'events', attributes: { name: 'Sick Leave', limitation_type_id: 4 } };
const PERSON = {
  id: '7',
  type: 'people',
  attributes: { first_name: 'Ada', last_name: 'Lovelace' },
};

function ent(
  id: string,
  start = '2026-01-01',
  end = '2026-12-31',
  allocated = '25.0',
): ProductiveEntitlement {
  return {
    id,
    type: 'entitlements',
    attributes: {
      start_date: start,
      end_date: end,
      allocated,
      used: '10.0',
      pending: '2.0',
      note: null,
    },
    relationships: {
      event: { data: { type: 'events', id: '1' } },
      person: { data: { type: 'people', id: '7' } },
    },
  };
}

function mockClient(overrides: Record<string, unknown> = {}) {
  return {
    listEvents: vi.fn().mockResolvedValue({ data: [VACATION, SICK] }),
    listEntitlements: vi.fn().mockResolvedValue({ data: [ent('100')], included: [PERSON] }),
    getEntitlement: vi.fn().mockResolvedValue({ data: ent('100'), included: [PERSON] }),
    updateEntitlement: vi.fn(),
    createEntitlement: vi.fn(),
    getPerson: vi.fn().mockResolvedValue({ data: PERSON }),
    ...overrides,
  } as unknown as ProductiveAPIClient & Record<string, ReturnType<typeof vi.fn>>;
}

const textOf = (r: { content: Array<{ text: string }> }) => r.content[0].text;

describe('list_entitlements', () => {
  it('shows allowance, taken and remaining per row', async () => {
    const client = mockClient();
    const out = textOf(await listEntitlementsTool(client, { person_id: '7', date: '2026-06-01' }));
    expect(client.listEntitlements).toHaveBeenCalledWith({
      person_id: '7',
      event_id: undefined,
      date: '2026-06-01',
    });
    expect(out).toContain('Ada Lovelace');
    expect(out).toContain('Allowance: 25 days');
    expect(out).toContain('remaining: 15 days');
    expect(out).toContain('2 days pending');
  });
});

describe('update_entitlement', () => {
  it('previews without writing', async () => {
    const client = mockClient();
    const out = textOf(
      await updateEntitlementTool(client, { entitlement_id: '100', adjust_by: 2 }),
    );
    expect(client.updateEntitlement).not.toHaveBeenCalled();
    expect(out).toContain('Allowance: 25 days -> 27 days');
    expect(out).toContain('Remaining: 15 days -> 17 days');
  });

  it('patches only the changed field and reads it back', async () => {
    const client = mockClient({
      updateEntitlement: vi
        .fn()
        .mockResolvedValue({ data: ent('100', undefined, undefined, '27.0') }),
    });
    await updateEntitlementTool(client, { entitlement_id: '100', adjust_by: 2, confirm: true });
    expect(client.updateEntitlement).toHaveBeenCalledWith('100', {
      data: { type: 'entitlements', attributes: { allocated: 27 } },
    });
  });

  it('fails loudly when the stored value differs', async () => {
    const client = mockClient({
      updateEntitlement: vi.fn().mockResolvedValue({ data: ent('100') }),
    });
    await expect(
      updateEntitlementTool(client, { entitlement_id: '100', allocated: 30, confirm: true }),
    ).rejects.toThrow(/stores 25 days instead of 30 days/);
  });

  it('refuses to go below what is taken, before calling the API', async () => {
    const client = mockClient();
    await expect(
      updateEntitlementTool(client, { entitlement_id: '100', allocated: 9 }),
    ).rejects.toThrow(/below what is already taken/);
  });

  it('resolves by person and type, and asks for an id when two cover the date', async () => {
    const one = mockClient();
    await updateEntitlementTool(one, {
      person_id: '7',
      absence_type: 'vac',
      date: '2026-06-01',
      adjust_by: 1,
    });
    expect(one.listEntitlements).toHaveBeenCalledWith({
      person_id: '7',
      event_id: '1',
      date: '2026-06-01',
    });

    const two = mockClient({
      listEntitlements: vi.fn().mockResolvedValue({ data: [ent('100'), ent('101')], included: [] }),
    });
    await expect(
      updateEntitlementTool(two, {
        person_id: '7',
        absence_type: 'Vacation',
        date: '2026-06-01',
        adjust_by: 1,
      }),
    ).rejects.toThrow(/Pass entitlement_id/);

    const none = mockClient({ listEntitlements: vi.fn().mockResolvedValue({ data: [] }) });
    await expect(
      updateEntitlementTool(none, { person_id: '7', absence_type: 'Vacation', adjust_by: 1 }),
    ).rejects.toThrow(/create_entitlement/);
  });
});

describe('create_entitlement', () => {
  const base = {
    person_id: '7',
    absence_type: 'Vacation',
    start_date: '2027-01-01',
    end_date: '2027-12-31',
    allocated: 25,
  };

  it('previews, then posts person as relationship and event as attribute', async () => {
    const client = mockClient({
      listEntitlements: vi.fn().mockResolvedValue({ data: [] }),
      createEntitlement: vi
        .fn()
        .mockResolvedValue({ data: ent('200', '2027-01-01', '2027-12-31') }),
    });
    expect(textOf(await createEntitlementTool(client, base))).toContain('Call again');
    expect(client.createEntitlement).not.toHaveBeenCalled();

    await createEntitlementTool(client, { ...base, confirm: true });
    const payload = client.createEntitlement.mock.calls[0][0];
    expect(payload.data.attributes).toEqual({
      start_date: '2027-01-01',
      end_date: '2027-12-31',
      allocated: 25,
      event_id: 1,
    });
    expect(payload.data.relationships.person.data.id).toBe('7');
  });

  it('refuses unlimited types, which the API would accept silently', async () => {
    await expect(
      createEntitlementTool(mockClient(), { ...base, absence_type: 'Sick' }),
    ).rejects.toThrow(McpError);
  });

  it('refuses an overlapping allowance unless allow_overlap is set', async () => {
    const client = mockClient({
      listEntitlements: vi
        .fn()
        .mockResolvedValue({ data: [ent('100', '2027-01-01', '2027-06-30')] }),
    });
    await expect(createEntitlementTool(client, base)).rejects.toThrow(
      /already has a Vacation allowance/,
    );
    const out = textOf(await createEntitlementTool(client, { ...base, allow_overlap: true }));
    expect(out).toContain('Call again');
  });
});
