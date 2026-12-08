import { describe, it, expect } from 'vitest';
import { join } from 'node:path';
import { isCatalogUnion, loadSpec, refClosure } from '../../scripts/lib/spec.ts';

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const many = (n: number) => Array.from({ length: n }, (_, i) => ref(`resource_${i}`));

describe('isCatalogUnion', () => {
  it('flags a oneOf/anyOf over many components', () => {
    expect(isCatalogUnion({ oneOf: many(214) })).toBe(true);
    expect(isCatalogUnion({ anyOf: many(20) })).toBe(true);
  });

  it('leaves an ordinary schema alone', () => {
    expect(isCatalogUnion({ anyOf: [ref('a'), { type: 'null' }] })).toBe(false);
    expect(isCatalogUnion({ type: 'object', properties: {} })).toBe(false);
    expect(isCatalogUnion(null)).toBe(false);
  });
});

describe('refClosure', () => {
  const components = {
    schemas: {
      resource_folder: { type: 'object', properties: { links: ref('_links') } },
      _links: { type: 'object' },
      _response_included: { oneOf: [ref('resource_folder'), ...many(30)] },
      resource_0: { properties: { deep: ref('resource_1') } },
    },
  };

  it('keeps a catalog union but does not follow its alternatives', () => {
    const roots = [{ data: ref('resource_folder'), included: ref('_response_included') }];

    const names = refClosure(roots, components).map((r) => r.name);

    expect(names.sort()).toEqual(['_links', '_response_included', 'resource_folder']);
  });

  it('still follows refs transitively elsewhere', () => {
    const names = refClosure([ref('resource_0')], components).map((r) => r.name);
    expect(names.sort()).toEqual(['resource_0', 'resource_1']);
  });

  // Regression: one shared union pulled all ~210 resource schemas into every
  // per-resource file, growing folders.yaml from 732 to 61922 lines.
  it('keeps the folders closure free of other resources in the stored spec', () => {
    const spec = loadSpec(join(__dirname, '../../docs/api-spec/productive-openapi.yaml'));
    const roots = Object.entries(spec.paths)
      .filter(([path]) => path.startsWith('/api/v2/folders'))
      .map(([, item]) => item);

    const resources = refClosure(roots, spec.components)
      .map((r) => r.name)
      .filter((name) => name.startsWith('resource_'));

    expect(resources).toEqual(['resource_folder']);
  });
});
