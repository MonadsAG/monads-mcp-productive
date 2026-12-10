import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { getConfig, type Config } from '../../src/config/index.js';
import { ProductiveAPIClient } from '../../src/api/client.js';
import { balanceOf, entitlementEventId, entitlementPersonId } from '../../src/api/entitlements.js';
import type { ProductiveEntitlement } from '../../src/api/types.js';

/**
 * Live cover for /entitlements (journal section 15): the filters really filter,
 * a create with person relationship + event_id attribute is accepted, a partial
 * PATCH leaves the rest alone, and the two 422s the tools translate still say
 * what translateEntitlementError matches on.
 *
 * Writes to the org: one entitlement in 2031, deleted in afterAll. Point
 * .dev.vars at the sandbox, never at production. Ids are read at runtime.
 */
describe.skipIf(!process.env.PRODUCTIVE_API_TOKEN)('entitlements (live)', () => {
  let config: Config;
  let client: ProductiveAPIClient;
  let all: ProductiveEntitlement[] = [];
  let createdId: string | null = null;

  beforeAll(async () => {
    config = getConfig();
    client = new ProductiveAPIClient(config);
    all = (await client.listEntitlements({ limit: 200 })).data ?? [];
  });

  afterAll(async () => {
    if (!createdId) return;
    // No client method on purpose (no delete tool); cleanup only.
    await fetch(`${config.PRODUCTIVE_API_BASE_URL}entitlements/${createdId}`, {
      method: 'DELETE',
      headers: {
        'X-Auth-Token': config.PRODUCTIVE_API_TOKEN,
        'X-Organization-Id': config.PRODUCTIVE_ORG_ID,
      },
    });
  });

  it('filters by person, event and covering date', async () => {
    const sample = all.find((e) => entitlementPersonId(e) && entitlementEventId(e));
    if (!sample) return;
    const personId = entitlementPersonId(sample) as string;
    const eventId = entitlementEventId(sample) as string;

    const byPerson = (await client.listEntitlements({ person_id: personId })).data;
    expect(byPerson.length).toBe(all.filter((e) => entitlementPersonId(e) === personId).length);

    const byEvent = (await client.listEntitlements({ event_id: eventId })).data;
    expect(byEvent.length).toBe(all.filter((e) => entitlementEventId(e) === eventId).length);

    const date = sample.attributes.start_date as string;
    const covering = (await client.listEntitlements({ date })).data;
    const expected = all.filter(
      (e) => (e.attributes.start_date ?? '') <= date && date <= (e.attributes.end_date ?? ''),
    );
    expect(covering.map((e) => e.id).sort()).toEqual(expected.map((e) => e.id).sort());
  });

  it('creates, patches partially and refuses invalid amounts', async () => {
    const events = (await client.listEvents()).data ?? [];
    const capped = events.find(
      (e) => e.attributes.limitation_type_id === 2 && !e.attributes.archived_at,
    );
    const personId = all.map(entitlementPersonId).find(Boolean);
    if (!capped || !personId) return;

    const created = await client.createEntitlement({
      data: {
        type: 'entitlements',
        attributes: {
          start_date: '2031-01-01',
          end_date: '2031-12-31',
          allocated: 10,
          event_id: Number(capped.id),
          note: 'integration test',
        },
        relationships: { person: { data: { type: 'people', id: personId } } },
      },
    });
    createdId = created.data.id;
    expect(entitlementEventId(created.data)).toBe(capped.id);

    const patched = await client.updateEntitlement(createdId, {
      data: { type: 'entitlements', attributes: { allocated: 12.5 } },
    });
    expect(balanceOf(patched.data).allocated).toBe(12.5);
    expect(patched.data.attributes.note).toBe('integration test');

    await expect(
      client.updateEntitlement(createdId, {
        data: { type: 'entitlements', attributes: { allocated: 10.3 } },
      }),
    ).rejects.toThrow(/full or half-day only/);
    await expect(
      client.updateEntitlement(createdId, {
        data: { type: 'entitlements', attributes: { allocated: -1 } },
      }),
    ).rejects.toThrow(/must be >= used/);
  });
});
