import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

import { SchemaIndex } from '../src/schema-index.js';
import { generateTemplate } from '../src/templates/generate.js';
import type { JsonSchema } from '../src/templates/schema.js';
import { TemplateProvider } from '../src/templates/index.js';
import type { SchemaIndexData } from '../src/types.js';

/** Substitute snippet placeholders with their defaults so the result can be parsed as YAML. */
function materialize(snippet: string): string {
  return snippet
    .replace(/\$\{\d+\|([^|]*)\|\}/g, (_all, options: string) => options.split(',')[0] ?? '')
    .replace(/\$\{\d+:([^}]*)\}/g, '$1')
    .replace(/\$\{\d+\}/g, '')
    .replace(/\$0\s*$/, '')
    .replace(/\$\d+/g, '');
}

const HELM_RELEASE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    apiVersion: { type: 'string' },
    kind: { type: 'string' },
    metadata: { type: 'object' },
    spec: {
      type: 'object',
      required: ['interval', 'chart'],
      properties: {
        interval: { type: 'string', pattern: '^([0-9]+(\\.[0-9]+)?(ms|s|m|h))+$' },
        chart: {
          type: 'object',
          required: ['spec'],
          properties: {
            spec: {
              type: 'object',
              required: ['chart'],
              properties: {
                chart: { type: 'string' },
                version: { type: 'string', default: '*' },
              },
            },
          },
        },
        suspend: { type: 'boolean' },
        values: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true },
      },
    },
  },
};

const ROUTE_SCHEMA: JsonSchema = {
  type: 'object',
  properties: {
    spec: {
      type: 'object',
      required: ['parentRefs'],
      properties: {
        parentRefs: {
          type: 'array',
          items: {
            type: 'object',
            required: ['name', 'kind'],
            properties: {
              name: { type: 'string' },
              kind: { type: 'string', enum: ['Gateway', 'Service'] },
            },
          },
        },
      },
    },
  },
};

describe('generateTemplate', () => {
  it('synthesizes the header even with no schema at all', () => {
    const { snippet } = generateTemplate({ gvk: { group: 'apps', version: 'v1', kind: 'Deployment' } });
    const parsed = parse(materialize(snippet));

    expect(parsed.apiVersion).toBe('apps/v1');
    expect(parsed.kind).toBe('Deployment');
    expect(parsed.metadata.name).toBe('deployment');
    expect(parsed.metadata.namespace).toBe('default');
  });

  it('omits namespace for cluster-scoped kinds', () => {
    const { snippet } = generateTemplate({
      gvk: { group: '', version: 'v1', kind: 'Namespace' },
      clusterScoped: true,
    });

    expect(parse(materialize(snippet)).metadata.namespace).toBeUndefined();
  });

  it('drops the group for core resources', () => {
    const { snippet } = generateTemplate({ gvk: { group: '', version: 'v1', kind: 'ConfigMap' } });

    expect(parse(materialize(snippet)).apiVersion).toBe('v1');
  });

  it('kebab-cases the default name, acronyms included', () => {
    const name = (kind: string): string =>
      parse(materialize(generateTemplate({ gvk: { group: 'x', version: 'v1', kind } }).snippet)).metadata.name;

    expect(name('HelmRelease')).toBe('helm-release');
    expect(name('HTTPRoute')).toBe('http-route');
  });

  it('emits required fields from the schema, recursing into objects', () => {
    const { snippet } = generateTemplate({
      gvk: { group: 'helm.toolkit.fluxcd.io', version: 'v2', kind: 'HelmRelease' },
      schema: HELM_RELEASE_SCHEMA,
    });
    const parsed = parse(materialize(snippet));

    expect(parsed.spec.interval).toBe('20m0s');
    expect(parsed.spec.chart.spec.chart).toBe('chart');
    // Optional fields stay out unless asked for.
    expect(parsed.spec.suspend).toBeUndefined();
  });

  it('turns a Flux duration pattern into a usable example rather than a regex', () => {
    const { snippet } = generateTemplate({
      gvk: { group: 'helm.toolkit.fluxcd.io', version: 'v2', kind: 'HelmRelease' },
      schema: HELM_RELEASE_SCHEMA,
    });

    expect(snippet).toContain('interval: ${');
    expect(snippet).toContain('20m0s');
  });

  it('includes optional fields on request, and defaults come through as literals', () => {
    const { snippet } = generateTemplate({
      gvk: { group: 'helm.toolkit.fluxcd.io', version: 'v2', kind: 'HelmRelease' },
      schema: HELM_RELEASE_SCHEMA,
      includeOptional: true,
    });
    const parsed = parse(materialize(snippet));

    expect(parsed.spec.chart.spec.version).toBe('*');
    expect(parsed.spec.suspend).toBe(true); // first branch of the true/false choice
  });

  it('does not recurse into free-form objects', () => {
    const { snippet } = generateTemplate({
      gvk: { group: 'helm.toolkit.fluxcd.io', version: 'v2', kind: 'HelmRelease' },
      schema: HELM_RELEASE_SCHEMA,
      includeOptional: true,
    });

    expect(snippet).toContain('values: {}');
  });

  it('writes list items flush with their key by default', () => {
    const { snippet } = generateTemplate({
      gvk: { group: 'gateway.networking.k8s.io', version: 'v1', kind: 'HTTPRoute' },
      schema: ROUTE_SCHEMA,
    });

    expect(snippet).toContain('  parentRefs:\n  - ');
    expect(parse(materialize(snippet)).spec.parentRefs[0].kind).toBe('Gateway');
  });

  it('indents list items when asked, and still parses', () => {
    const { snippet } = generateTemplate({
      gvk: { group: 'gateway.networking.k8s.io', version: 'v1', kind: 'HTTPRoute' },
      schema: ROUTE_SCHEMA,
      style: { indent: 2, sequenceIndent: true },
    });

    expect(snippet).toContain('  parentRefs:\n    - ');
    expect(parse(materialize(snippet)).spec.parentRefs[0].name).toBe('name');
  });

  it('renders enums as a snippet choice', () => {
    const { snippet } = generateTemplate({
      gvk: { group: 'gateway.networking.k8s.io', version: 'v1', kind: 'HTTPRoute' },
      schema: ROUTE_SCHEMA,
    });

    expect(snippet).toMatch(/kind: \$\{\d+\|Gateway,Service\|\}/);
  });

  it('numbers tab stops sequentially with no gaps or repeats', () => {
    const { snippet } = generateTemplate({
      gvk: { group: 'helm.toolkit.fluxcd.io', version: 'v2', kind: 'HelmRelease' },
      schema: HELM_RELEASE_SCHEMA,
    });

    const stops = [...snippet.matchAll(/\$\{(\d+)[:|]/g)].map((m) => Number(m[1]));
    expect(stops).toEqual(stops.map((_, i) => i + 1));
  });
});

const INDEX: SchemaIndexData = {
  schemaVersion: 3,
  generatedAt: '2026-07-30T00:00:00.000Z',
  core: {
    base: 'https://core.example',
    k8sVersion: 'v1.34.1',
    dir: '{k8sVersion}-standalone-strict',
    definitionsFile: '_definitions.json',
    defs: { '/v1/Namespace': 'io.k8s.api.core.v1.Namespace', 'apps/v1/Deployment': 'io.k8s.api.apps.v1.Deployment' },
    clusterScoped: ['Namespace'],
  },
  crd: {
    base: 'https://crd.example',
    mirror: 'https://crd.example',
    groups: { 'helm.toolkit.fluxcd.io': { helmrelease: { k: 'HelmRelease', v: ['v2'] } } },
  },
  extras: [],
};

describe('TemplateProvider', () => {
  const curated = {
    templates: {
      'helm.toolkit.fluxcd.io/v2/HelmRelease': {
        description: 'Flux HelmRelease',
        body: ['apiVersion: helm.toolkit.fluxcd.io/v2', 'kind: HelmRelease', 'spec:', '  interval: ${1:20m0s}'],
      },
    },
  };

  const provider = (): TemplateProvider =>
    new TemplateProvider({ index: SchemaIndex.load(INDEX), curated });

  it('offers every known kind', () => {
    const labels = provider().list().map((s) => s.label);

    expect(labels).toContain('Deployment');
    expect(labels).toContain('Namespace');
    expect(labels).toContain('HelmRelease');
  });

  it('ranks curated templates first', () => {
    expect(provider().list()[0]!.label).toBe('HelmRelease');
  });

  it('prefers the curated body over generation', () => {
    const suggestion = provider().forGvk({ group: 'helm.toolkit.fluxcd.io', version: 'v2', kind: 'HelmRelease' })!;

    expect(suggestion.curated).toBe(true);
    expect(suggestion.snippet).toContain('interval: ${1:20m0s}');
    expect(suggestion.description).toBe('Flux HelmRelease');
  });

  it('falls back to a header skeleton, which is enough to make the schema take over', () => {
    const suggestion = provider().forGvk({ group: 'apps', version: 'v1', kind: 'Deployment' })!;

    expect(suggestion.curated).toBe(false);
    expect(parse(materialize(suggestion.snippet))).toMatchObject({ apiVersion: 'apps/v1', kind: 'Deployment' });
  });

  it('enriches a generated suggestion once the schema is available', () => {
    const p = provider();
    const before = p.forGvk({ group: 'apps', version: 'v1', kind: 'Deployment' })!;
    const after = p.enrich(before, HELM_RELEASE_SCHEMA);

    expect(before.snippet).not.toContain('interval');
    expect(after.snippet).toContain('interval');
  });

  it('leaves curated suggestions alone when enriching', () => {
    const p = provider();
    const curatedSuggestion = p.forGvk({ group: 'helm.toolkit.fluxcd.io', version: 'v2', kind: 'HelmRelease' })!;

    expect(p.enrich(curatedSuggestion, HELM_RELEASE_SCHEMA)).toBe(curatedSuggestion);
  });

  it('honours cluster scope in generated skeletons', () => {
    const suggestion = provider().forGvk({ group: '', version: 'v1', kind: 'Namespace' })!;

    expect(parse(materialize(suggestion.snippet)).metadata.namespace).toBeUndefined();
  });
});
