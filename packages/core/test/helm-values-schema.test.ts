import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import type { JsonSchema } from '../src/templates/schema.js';
import { readValuesDoc } from '../src/helm/values-doc.js';
import { buildValuesSchema } from '../src/helm/values-schema.js';

/**
 * The fixtures are verbatim excerpts of cilium 1.18.6 and argo-cd 9.4.17, chosen because between
 * them they cover both failure modes seen in the wild: a chart that ships a schema with no prose
 * in it at all, and a chart that ships no schema whatsoever.
 */
function fixture(name: string): string {
  return readFileSync(fileURLToPath(new URL(`./fixtures/helm/${name}`, import.meta.url)), 'utf8');
}

const CILIUM_VALUES = fixture('cilium-values.yaml');
const CILIUM_SCHEMA = fixture('cilium-values.schema.json');
const ARGOCD_VALUES = fixture('argo-cd-values.yaml');

function at(schema: JsonSchema, path: string): JsonSchema | undefined {
  let node: JsonSchema | undefined = schema;
  for (const segment of path.split('.')) node = node?.properties?.[segment];
  return node;
}

describe('readValuesDoc', () => {
  it('reads a helm-docs comment', () => {
    expect(readValuesDoc(CILIUM_VALUES).get('ipam.mode')).toMatchObject({
      description: expect.stringContaining('Configure IP Address Management mode'),
      default: 'cluster-pool',
    });
  });

  it('reads the first key of a nested block, whose comment attaches to the block', () => {
    // `debug.enabled` is the first entry under `debug:`, and its comment lands on the *map* rather
    // than on the key. Getting this wrong silently loses the first documented key of every section.
    expect(readValuesDoc(CILIUM_VALUES).get('debug.enabled')).toEqual({
      description: 'Enable debug logging',
      default: false,
    });
  });

  it('drops @schema annotation blocks, which are instructions to a generator', () => {
    const entry = readValuesDoc(CILIUM_VALUES).get('namespaceOverride');

    expect(entry?.description).toBe(
      'namespaceOverride allows to override the destination namespace for Cilium resources. ' +
        'This property allows to use Cilium as part of an Umbrella Chart with different targets.',
    );
    expect(entry?.description).not.toContain('type:');
  });

  it('handles the @schema@ spelling cilium also uses', () => {
    const entry = readValuesDoc(CILIUM_VALUES).get('kubeProxyReplacement');

    expect(entry?.description).toContain('Configure the kube-proxy replacement');
    expect(entry?.description).not.toContain('[string, boolean]');
  });

  it('prefers @default over the literal value', () => {
    expect(readValuesDoc(ARGOCD_VALUES).get('namespaceOverride')).toMatchObject({
      description: 'Override the namespace',
      default: '`.Release.Namespace`',
    });
  });

  it('ignores everything above the -- marker, which is not the documentation', () => {
    // `## Globally shared configuration` sits above `global:` and `## Used for ingresses…` sits
    // between the marker line and the key.
    expect(readValuesDoc(ARGOCD_VALUES).get('global.domain')?.description).toBe(
      'Default domain used by all components Used for ingresses, certificates, SSO, notifications, etc.',
    );
  });

  it('skips a key marked @ignored', () => {
    const docs = readValuesDoc('# @ignored\ninternal:\n  port: 8080\n');

    expect(docs.has('internal')).toBe(false);
  });

  it('falls back to a plain comment block when no marker is present', () => {
    const docs = readValuesDoc('## How many replicas to run.\n## Two is the minimum.\nreplicas: 2\n');

    expect(docs.get('replicas')?.description).toBe('How many replicas to run. Two is the minimum.');
  });
});

describe('buildValuesSchema', () => {
  it('gives a typed schema its missing prose', () => {
    // cilium's published schema declares 164 properties and not one description. The types come
    // from it, the sentences come from values.yaml, and neither source alone is enough.
    const schema = buildValuesSchema({
      valuesYaml: CILIUM_VALUES,
      valuesSchemaJson: CILIUM_SCHEMA,
    });

    expect(JSON.parse(CILIUM_SCHEMA).properties.ipam.properties.mode.description).toBeUndefined();
    expect(at(schema, 'ipam.mode')).toMatchObject({
      type: 'string',
      description: expect.stringContaining('Configure IP Address Management mode'),
      default: 'cluster-pool',
    });
  });

  it('keeps constraints the schema declares that comments cannot express', () => {
    const schema = buildValuesSchema({ valuesYaml: CILIUM_VALUES, valuesSchemaJson: CILIUM_SCHEMA });

    expect(at(schema, 'kubeProxyReplacement')?.type).toEqual(['string', 'boolean']);
  });

  it('works with no schema at all, inferring types from the defaults', () => {
    const schema = buildValuesSchema({ valuesYaml: ARGOCD_VALUES });

    expect(at(schema, 'crds.install')).toMatchObject({
      type: 'boolean',
      description: 'Install and upgrade CRDs',
      default: true,
    });
    expect(at(schema, 'global.domain')?.type).toBe('string');
  });

  it('works with no values.yaml, keeping whatever the schema declares', () => {
    const schema = buildValuesSchema({ valuesSchemaJson: CILIUM_SCHEMA });

    expect(at(schema, 'ipam.mode')?.type).toBe('string');
    expect(at(schema, 'ipam.mode')?.description).toBeUndefined();
  });

  it('resolves a schema that is nothing but a root $ref into $defs', () => {
    // cert-manager publishes exactly this shape. A walker that does not follow the root pointer
    // sees an empty object and offers no completions at all.
    const schema = buildValuesSchema({
      valuesSchemaJson: JSON.stringify({
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        $ref: '#/$defs/helm-values',
        $defs: {
          'helm-values': {
            type: 'object',
            properties: { replicaCount: { $ref: '#/$defs/replicas' } },
          },
          replicas: { type: 'integer', description: 'Number of replicas' },
        },
      }),
    });

    expect(at(schema, 'replicaCount')).toMatchObject({
      type: 'integer',
      description: 'Number of replicas',
    });
    expect(schema.$defs).toBeUndefined();
  });

  it('strips required and additionalProperties, which would flag partial values as broken', () => {
    // Values legitimately arrive split across a HelmRelease and a ConfigMap, so a fragment missing
    // a required key is normal. This feature adds completions, not diagnostics.
    const schema = buildValuesSchema({
      valuesSchemaJson: JSON.stringify({
        type: 'object',
        required: ['image'],
        additionalProperties: false,
        properties: {
          image: { type: 'object', required: ['tag'], additionalProperties: false, properties: { tag: { type: 'string' } } },
        },
      }),
    });

    expect(schema.required).toBeUndefined();
    expect(schema.additionalProperties).toBeUndefined();
    expect(at(schema, 'image')?.required).toBeUndefined();
    expect(at(schema, 'image')?.additionalProperties).toBeUndefined();
  });

  it('adds documented keys the schema never declared', () => {
    const schema = buildValuesSchema({
      valuesSchemaJson: JSON.stringify({ type: 'object', properties: { known: { type: 'string' } } }),
      valuesYaml: '# -- Something the schema forgot\nundeclared: 1\n',
    });

    expect(at(schema, 'undeclared')?.description).toBe('Something the schema forgot');
  });

  it('survives a malformed schema by falling back to the values file', () => {
    const schema = buildValuesSchema({ valuesSchemaJson: '{ not json', valuesYaml: ARGOCD_VALUES });

    expect(at(schema, 'crds.install')?.type).toBe('boolean');
  });

  it('returns an empty schema when there is nothing to work from', () => {
    expect(buildValuesSchema({})).toEqual({});
  });
});
