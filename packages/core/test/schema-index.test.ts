import { describe, expect, it } from 'vitest';

import { refUrl, SchemaIndex } from '../src/schema-index.js';
import type { SchemaIndexData } from '../src/types.js';

function fixture(overrides: Partial<SchemaIndexData> = {}): SchemaIndexData {
  return {
    schemaVersion: 3,
    generatedAt: '2026-07-30T00:00:00.000Z',
    core: {
      base: 'https://core.example/base',
      k8sVersion: 'v1.34.1',
      dir: '{k8sVersion}-standalone-strict',
      definitionsFile: '_definitions.json',
      defs: {
        '/v1/Pod': 'io.k8s.api.core.v1.Pod',
        'apps/v1/Deployment': 'io.k8s.api.apps.v1.Deployment',
      },
      clusterScoped: ['Namespace'],
    },
    crd: {
      base: 'https://crd.example/main',
      mirror: 'https://crd.example/mirror',
      groups: {
        'helm.toolkit.fluxcd.io': { helmrelease: { k: 'HelmRelease', v: ['v2', 'v2beta2'] } },
        'kustomize.toolkit.fluxcd.io': { kustomization: { k: 'Kustomization', v: ['v1'] } },
        'operator.victoriametrics.com': { vmpodscrape: { k: 'Vmpodscrape', v: ['v1beta1'] } },
      },
    },
    extras: [
      {
        gvk: 'kustomize.config.k8s.io/v1beta1/Kustomization',
        url: 'https://schemastore.example/kustomization.json',
        name: 'kustomization.yaml',
      },
    ],
    ...overrides,
  };
}

describe('SchemaIndex', () => {
  it('builds a core URL that carries the definition as a JSON pointer, not in the URL', () => {
    const ref = SchemaIndex.load(fixture()).lookup({ group: 'apps', version: 'v1', kind: 'Deployment' });

    expect(ref?.url).toBe('https://core.example/base/v1.34.1-standalone-strict/_definitions.json');
    expect(ref?.pointer).toBe('/definitions/io.k8s.api.apps.v1.Deployment');
    expect(refUrl(ref!)).toBe(
      'https://core.example/base/v1.34.1-standalone-strict/_definitions.json#/definitions/io.k8s.api.apps.v1.Deployment',
    );
  });

  it('resolves the core group, which has no group segment', () => {
    const ref = SchemaIndex.load(fixture()).lookup({ group: '', version: 'v1', kind: 'Pod' });

    expect(ref?.source).toBe('core');
    expect(ref?.displayName).toBe('v1 Pod');
  });

  it('builds CRD catalog URLs from the lowercased kind', () => {
    const ref = SchemaIndex.load(fixture()).lookup({
      group: 'helm.toolkit.fluxcd.io',
      version: 'v2',
      kind: 'HelmRelease',
    });

    expect(ref?.url).toBe('https://crd.example/main/helm.toolkit.fluxcd.io/helmrelease_v2.json');
  });

  it('tells the two Kustomization kinds apart by apiVersion', () => {
    const index = SchemaIndex.load(fixture());

    const kustomize = index.lookup({ group: 'kustomize.config.k8s.io', version: 'v1beta1', kind: 'Kustomization' });
    const flux = index.lookup({ group: 'kustomize.toolkit.fluxcd.io', version: 'v1', kind: 'Kustomization' });

    expect(kustomize?.url).toBe('https://schemastore.example/kustomization.json');
    expect(kustomize?.source).toBe('extra');
    expect(flux?.url).toBe('https://crd.example/main/kustomize.toolkit.fluxcd.io/kustomization_v1.json');
    expect(flux?.source).toBe('crd');
  });

  it('looks up case-insensitively, so a bad casing guess cannot break resolution', () => {
    // The index records `Vmpodscrape` because the schema never spells the kind out; a real
    // manifest says `VMPodScrape`. Resolution must not care.
    const ref = SchemaIndex.load(fixture()).lookup({
      group: 'operator.victoriametrics.com',
      version: 'v1beta1',
      kind: 'VMPodScrape',
    });

    expect(ref?.url).toBe('https://crd.example/main/operator.victoriametrics.com/vmpodscrape_v1beta1.json');
  });

  it('returns undefined for an unknown version instead of fabricating a URL', () => {
    const ref = SchemaIndex.load(fixture()).lookup({
      group: 'helm.toolkit.fluxcd.io',
      version: 'v3',
      kind: 'HelmRelease',
    });

    expect(ref).toBeUndefined();
  });

  it('lets user overrides win over every built-in source', () => {
    const index = SchemaIndex.load(fixture(), {
      userSchemas: { 'apps/v1/Deployment': 'https://mine.example/deployment.json#/definitions/Deployment' },
    });

    const ref = index.lookup({ group: 'apps', version: 'v1', kind: 'Deployment' });

    expect(ref?.source).toBe('user');
    expect(ref?.url).toBe('https://mine.example/deployment.json');
    expect(ref?.pointer).toBe('/definitions/Deployment');
  });

  it('honours disabled sources', () => {
    const index = SchemaIndex.load(fixture(), { sources: { crdCatalog: false } });

    expect(index.lookup({ group: 'apps', version: 'v1', kind: 'Deployment' })).toBeDefined();
    expect(index.lookup({ group: 'helm.toolkit.fluxcd.io', version: 'v2', kind: 'HelmRelease' })).toBeUndefined();
  });

  it('applies a kubernetesVersion override to core URLs', () => {
    const index = SchemaIndex.load(fixture(), { kubernetesVersion: 'v1.30.0' });

    expect(index.lookup({ group: '', version: 'v1', kind: 'Pod' })?.url).toContain('v1.30.0-standalone-strict');
  });

  it('orders lookupByKind with the preferred version first', () => {
    const versions = SchemaIndex.load(fixture())
      .lookupByKind('helmrelease')
      .map((r) => r.gvk.version);

    expect(versions).toEqual(['v2', 'v2beta2']);
  });

  it('offers both Kustomization groups for kind completion', () => {
    const entry = SchemaIndex.load(fixture())
      .allKinds()
      .find((k) => k.kind === 'Kustomization');

    expect(entry?.apiVersions).toEqual(['kustomize.config.k8s.io/v1beta1', 'kustomize.toolkit.fluxcd.io/v1']);
  });

  it('knows which core kinds are cluster-scoped', () => {
    const index = SchemaIndex.load(fixture());

    expect(index.isClusterScoped({ group: '', version: 'v1', kind: 'Namespace' })).toBe(true);
    expect(index.isClusterScoped({ group: '', version: 'v1', kind: 'Pod' })).toBe(false);
  });

  it('rejects an index built for a different schemaVersion', () => {
    expect(() => SchemaIndex.load({ ...fixture(), schemaVersion: 2 as 3 })).toThrow(/schemaVersion/);
  });
});

it('resolves kind cluster configuration from the shipped catalog', async () => {
  const { default: data } = await import('../data/index.json');
  const ref = SchemaIndex.load(data as SchemaIndexData).lookup({
    group: 'kind.x-k8s.io', version: 'v1alpha4', kind: 'Cluster',
  });
  expect(refUrl(ref!)).toBe('https://www.schemastore.org/kind-cluster.json');
});
