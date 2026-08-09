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

  it('reads a note trailing the value, which for many keys is the only text there is', () => {
    const docs = readValuesDoc('metricsIp: "" # Metrics listen IP. If empty, defaults to ipBind\n');

    expect(docs.get('metricsIp')?.description).toBe('Metrics listen IP. If empty, defaults to ipBind');
  });

  it('attributes a note on a block key to that key, not to its first child', () => {
    // `sftp: # note` puts the comment in the block's `commentBefore` — the same place a comment
    // written above the block's first child lands. Getting it wrong documents the wrong key.
    const docs = readValuesDoc('sftp: # SFTP server settings\n  enabled: false\n');

    expect(docs.get('sftp')?.description).toBe('SFTP server settings');
    expect(docs.get('sftp.enabled')?.description).toBeUndefined();
  });

  it('ignores a commented-out example parked above a key', () => {
    // cluster-api-operator writes twenty lines of sample YAML above `addon`. Rendered into a
    // completion popup it arrives as one long smear of config across the list.
    const docs = readValuesDoc(
      [
        '# addon:',
        '#   docker: {}',
        '#   name: ""              # Name, required',
        '#   namespace: ""         # Optional',
        '#   version: ""           # Optional',
        'addon: {}',
      ].join('\n'),
    );

    expect(docs.get('addon')?.description).toBeUndefined();
  });

  it('drops a section rule drawn above a group of keys', () => {
    const docs = readValuesDoc('# ---\n# Cluster API provider options\ncore: {}\n');

    expect(docs.get('core')?.description).toBe('Cluster API provider options');
  });

  it('stops at the worked example that follows a documented sentence', () => {
    const docs = readValuesDoc(
      ['# -- Array of extra K8s manifests to deploy', '# - apiVersion: v1', '#   kind: Secret', 'extraObjects: []'].join('\n'),
    );

    expect(docs.get('extraObjects')?.description).toBe('Array of extra K8s manifests to deploy');
  });

  it('takes only the first line of a trailing note', () => {
    // What follows a value is handed over whole, and what follows is often a commented-out block
    // that has nothing to do with the key it landed on.
    const docs = readValuesDoc(
      ['extraObjects: [] # keep this short', '# - apiVersion: v1', '#   kind: Secret'].join('\n'),
    );

    expect(docs.get('extraObjects')?.description).toBe('keep this short');
  });

  it('keeps a remark that merely looks like a key', () => {
    const docs = readValuesDoc('route: "" # Note: only for OpenShift\n');

    expect(docs.get('route')?.description).toBe('Note: only for OpenShift');
  });

  it('still prefers the comment above the key when both exist', () => {
    const docs = readValuesDoc('# -- The deliberate one\nreplicas: 2 # an aside\n');

    expect(docs.get('replicas')?.description).toBe('The deliberate one');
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

  it('gives a key with a null default a type, or it completes without its colon', () => {
    // yaml-language-server picks a property's insert text from its type and, finding none, falls
    // through to returning the bare key — which is how `existingSshConfigSecret` got written
    // without a `:` and stopped being a key at all.
    const schema = buildValuesSchema({
      valuesYaml: '# -- Name of an existing Secret\nexistingSshConfigSecret: null\n',
    });
    const node = at(schema, 'existingSshConfigSecret')!;

    expect(node.description).toBe('Name of an existing Secret');
    expect(Array.isArray(node.type) ? node.type[0] : node.type).toBe('string');
    expect(node.type).toContain('object');
  });

  it('stops a large block from writing itself out when its key is accepted', () => {
    // The language server writes every non-required property that carries a default. With defaults
    // taken from a chart's values file, accepting `sftp` produced forty-three lines.
    const big = ['big:', ...Array.from({ length: 20 }, (_, i) => `  key${i}: ""`)].join('\n');
    const schema = buildValuesSchema({ valuesYaml: `${big}\n` }, { maxExpandedKeys: 12 });

    const children = Object.values(at(schema, 'big')!.properties!);
    expect(children).toHaveLength(20);
    expect(children.every((child) => child.default === undefined)).toBe(true);
  });

  it('leaves a small block expanding, which is the behaviour worth keeping', () => {
    const ingress = 'ingress:\n  enabled: false\n  className: ""\n  host: example.com\n';
    const schema = buildValuesSchema({ valuesYaml: ingress }, { maxExpandedKeys: 12 });

    const children = Object.values(at(schema, 'ingress')!.properties!);
    expect(children.every((child) => child.default !== undefined)).toBe(true);
  });

  it('never expands when the cap is zero', () => {
    const schema = buildValuesSchema({ valuesYaml: 'a:\n  b: 1\n' }, { maxExpandedKeys: 0 });

    expect(at(schema, 'a.b')?.default).toBeUndefined();
  });
});
