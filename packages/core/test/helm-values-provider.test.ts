import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { ChartIndex } from '../src/helm/chart-index.js';
import { ChartLoader } from '../src/helm/fetch/loader.js';
import { ChartValuesProvider, wrapAtPath } from '../src/helm/values-provider.js';
import { SchemaResolver } from '../src/resolve.js';
import { SchemaIndex } from '../src/schema-index.js';

const REPOSITORY = `apiVersion: source.toolkit.fluxcd.io/v1
kind: HelmRepository
metadata:
  name: cilium
spec:
  url: https://helm.cilium.io/
`;

const RELEASE = `apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: cilium
spec:
  chart:
    spec:
      chart: cilium
      version: 1.18.6
      sourceRef:
        kind: HelmRepository
        name: cilium
  values:
    ipam:
      mode: kubernetes
`;

const INDEX_DATA = {
  schemaVersion: 3 as const,
  generatedAt: '2026-01-01T00:00:00Z',
  core: {
    base: 'https://example.invalid',
    k8sVersion: 'v1.33.0',
    dir: '{k8sVersion}-standalone-strict',
    definitionsFile: '_definitions.json',
    defs: {},
    clusterScoped: [],
  },
  crd: {
    base: 'https://crds.invalid',
    mirror: 'https://crds-mirror.invalid',
    groups: {
      'helm.toolkit.fluxcd.io': { helmrelease: { k: 'HelmRelease', v: ['v2'] } },
    },
  },
  extras: [],
};

/** A provider whose chart fetches never touch the network. */
async function provider(files: Record<string, string> = { 'file:///repo.yaml': REPOSITORY }) {
  const index = new ChartIndex();
  for (const [uri, text] of Object.entries(files)) index.addFile(uri, text);

  const loader = new ChartLoader({
    cacheDir: await mkdtemp(join(tmpdir(), 'kubeschema-provider-')),
    useHelmCache: false,
    fetchImpl: async (url) => {
      const body = url.endsWith('index.yaml')
        ? 'apiVersion: v1\nentries:\n  cilium:\n  - name: cilium\n    urls:\n    - cilium-1.18.6.tgz\n    version: 1.18.6\n'
        : undefined;
      return {
        ok: body !== undefined,
        status: body === undefined ? 404 : 200,
        statusText: 'x',
        text: async () => body ?? '',
        json: async () => ({}),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    },
  });

  return new ChartValuesProvider({ index, loader });
}

function resolver(charts?: ChartValuesProvider): SchemaResolver {
  return new SchemaResolver({ index: SchemaIndex.load(INDEX_DATA), charts });
}

describe('ChartValuesProvider.bindings', () => {
  it('binds a HelmRelease to the chart its sourceRef names', async () => {
    const bindings = (await provider()).bindings('file:///release.yaml', RELEASE);

    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toMatchObject({
      docIndex: 0,
      label: 'cilium 1.18.6',
      valuesPath: ['spec', 'values'],
      location: { type: 'http', chart: 'cilium', version: '1.18.6' },
    });
  });

  it('binds nothing when the repository has not been indexed', async () => {
    const bindings = (await provider({})).bindings('file:///release.yaml', RELEASE);

    expect(bindings).toEqual([]);
  });

  it('re-answers once the workspace crawl catches up', async () => {
    // The same file resolves to nothing before the HelmRepository has been seen and to a chart
    // afterwards, so a binding cache keyed on content alone would be wrong for the file's lifetime.
    const index = new ChartIndex();
    const loader = new ChartLoader({ cacheDir: await mkdtemp(join(tmpdir(), 'ks-')), fetchImpl: async () => {
      throw new Error('offline');
    } });
    const charts = new ChartValuesProvider({ index, loader });

    expect(charts.bindings('file:///release.yaml', RELEASE)).toEqual([]);
    index.addFile('file:///repo.yaml', REPOSITORY);

    expect(charts.bindings('file:///release.yaml', RELEASE)).toHaveLength(1);
  });

  it('honours an explicit chart directive over any inference', async () => {
    const text = `# kubeschema: chart=oci://ghcr.io/org/thing version=1.2.3\nreplicas: 2\n`;

    expect((await provider({})).bindings('file:///values.yaml', text)).toMatchObject([
      { valuesPath: [], location: { type: 'oci', ref: 'oci://ghcr.io/org/thing', version: '1.2.3' } },
    ]);
  });
});

describe('SchemaResolver with chart values', () => {
  it('splices the chart schema in beside the CRD schema', async () => {
    const resolution = resolver(await provider()).resolveFile('file:///release.yaml', RELEASE)!;
    const entry = JSON.parse(resolution.payload).schemaSequence[0];

    // Sibling `properties` next to a `$ref` get shadowed by the target's, so the two schemas have
    // to meet as separate `allOf` branches.
    expect(entry.allOf).toHaveLength(2);
    expect(entry.allOf[1].$ref).toMatch(/^kubeschema:\/\/chart-values\//);
    expect(entry.name).toBe('helm.toolkit.fluxcd.io/v2 HelmRelease (cilium 1.18.6)');
  });

  it('leaves the payload exactly as it was when no chart is bound', async () => {
    const withProvider = resolver(await provider({})).resolveFile('file:///release.yaml', RELEASE)!;
    const without = resolver().resolveFile('file:///release.yaml', RELEASE)!;

    expect(withProvider.payload).toBe(without.payload);
    expect(JSON.parse(without.payload).schemaSequence[0].allOf).toBeUndefined();
  });

  it('changes the content URI when the chart version changes', async () => {
    // Every GVK stays the same across this edit, so without the chart in the signature the server
    // would keep serving the schema it already cached under the old URI.
    const charts = await provider();
    const before = resolver(charts).resolveFile('file:///release.yaml', RELEASE)!;
    const after = resolver(charts).resolveFile(
      'file:///release.yaml',
      RELEASE.replace('1.18.6', '1.19.5'),
    )!;

    expect(after.contentUri).not.toBe(before.contentUri);
  });

  it('gives a bare values file a schema even though it is not a resource', async () => {
    const text = '# kubeschema: chart=cilium version=1.18.6 repo=https://helm.cilium.io/\nipam:\n  mode: kubernetes\n';
    const resolution = resolver(await provider({})).resolveFile('file:///values.yaml', text);

    expect(resolution).not.toBeNull();
    expect(JSON.parse(resolution!.payload).schemaSequence[0].$ref).toMatch(/chart-values/);
  });

  it('still ignores plain YAML that has nothing to do with Kubernetes', async () => {
    const resolution = resolver(await provider()).resolveFile(
      'file:///ansible.yaml',
      '- hosts: all\n  tasks:\n  - name: ping\n',
    );

    expect(resolution).toBeNull();
  });

  it('routes a chart-values URI to the provider and everything else to the payload cache', async () => {
    const charts = await provider();
    const r = resolver(charts);
    const resolution = r.resolveFile('file:///release.yaml', RELEASE)!;
    const chartUri = JSON.parse(resolution.payload).schemaSequence[0].allOf[1].$ref;

    expect(await r.contentFor(resolution.contentUri)).toBe(resolution.payload);
    // The stub serves an index but no tarball, so the chart cannot be built — and an empty schema
    // is the right answer, because it constrains nothing.
    expect(JSON.parse(await r.contentFor(chartUri))).toEqual({});
  });
});

describe('wrapAtPath', () => {
  it('nests the values schema under the path that leads to it', () => {
    expect(wrapAtPath({ type: 'object' }, ['spec', 'values'])).toEqual({
      type: 'object',
      properties: { spec: { type: 'object', properties: { values: { type: 'object' } } } },
    });
  });

  it('returns the schema untouched for a bare values file', () => {
    expect(wrapAtPath({ type: 'object' }, [])).toEqual({ type: 'object' });
  });

  it('places an array index without constraining its neighbours', () => {
    // ArgoCD's `spec.sources[1]` may be a different chart from `sources[0]`.
    expect(wrapAtPath({ type: 'object' }, ['sources', 1, 'helm'])).toEqual({
      type: 'object',
      properties: {
        sources: {
          type: 'array',
          items: [{}, { type: 'object', properties: { helm: { type: 'object' } } }],
        },
      },
    });
  });
});
