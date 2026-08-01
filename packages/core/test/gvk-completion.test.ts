import { describe, expect, it } from 'vitest';

import { companionLine, completeGvk } from '../src/completion/gvk.js';
import { SchemaIndex } from '../src/schema-index.js';
import type { SchemaIndexData } from '../src/types.js';

const DATA: SchemaIndexData = {
  schemaVersion: 3,
  generatedAt: '2026-08-01T00:00:00.000Z',
  core: {
    base: 'https://core.example',
    k8sVersion: 'v1.34.1',
    dir: '{k8sVersion}-standalone-strict',
    definitionsFile: '_definitions.json',
    defs: {
      '/v1/ConfigMap': 'io.k8s.api.core.v1.ConfigMap',
      'apps/v1/Deployment': 'io.k8s.api.apps.v1.Deployment',
    },
    clusterScoped: [],
  },
  crd: {
    base: 'https://crd.example',
    mirror: 'https://crd.example',
    groups: {
      'helm.toolkit.fluxcd.io': { helmrelease: { k: 'HelmRelease', v: ['v2', 'v2beta2'] } },
      'kustomize.toolkit.fluxcd.io': { kustomization: { k: 'Kustomization', v: ['v1'] } },
    },
  },
  extras: [
    { gvk: 'kustomize.config.k8s.io/v1beta1/Kustomization', url: 'https://schemastore.example/kustomization.json' },
  ],
};

const index = SchemaIndex.load(DATA);

const complete = (text: string, line: number, linePrefix: string) =>
  completeGvk(index, { text, line, linePrefix });

describe('completing kind:', () => {
  it('offers kinds with the apiVersion that goes with each', () => {
    const results = complete('kind: \n', 0, 'kind: ');
    const deployment = results.find((r) => r.value === 'Deployment');

    expect(deployment?.companion).toEqual({ key: 'apiVersion', value: 'apps/v1' });
  });

  it('distinguishes the two Kustomizations by group', () => {
    const groups = complete('kind: \n', 0, 'kind: ')
      .filter((r) => r.value === 'Kustomization')
      .map((r) => r.detail);

    expect(groups).toContain('kustomize.toolkit.fluxcd.io/v1');
    expect(groups).toContain('kustomize.config.k8s.io/v1beta1');
  });

  it('narrows to the group once apiVersion is written', () => {
    const text = 'apiVersion: apps/v1\nkind: \n';
    const results = complete(text, 1, 'kind: ');

    expect(results.map((r) => r.value)).toEqual(['Deployment']);
    // The apiVersion is already correct, so there is nothing to write alongside.
    expect(results[0]!.companion).toBeUndefined();
  });

  it('offers every version of a kind, newest first', () => {
    const versions = complete('kind: \n', 0, 'kind: ')
      .filter((r) => r.value === 'HelmRelease')
      .map((r) => r.detail);

    expect(versions).toEqual(['helm.toolkit.fluxcd.io/v2', 'helm.toolkit.fluxcd.io/v2beta2']);
  });
});

describe('completing apiVersion:', () => {
  it('narrows to the versions that carry the kind', () => {
    const text = 'apiVersion: \nkind: HelmRelease\n';
    const results = complete(text, 0, 'apiVersion: ');

    expect(results.map((r) => r.value)).toEqual([
      'helm.toolkit.fluxcd.io/v2',
      'helm.toolkit.fluxcd.io/v2beta2',
    ]);
  });

  it('offers every known group when no kind is written yet', () => {
    const values = complete('apiVersion: \n', 0, 'apiVersion: ').map((r) => r.value);

    expect(values).toContain('apps/v1');
    expect(values).toContain('helm.toolkit.fluxcd.io/v2');
    expect(new Set(values).size).toBe(values.length);
  });
});

describe('completing anywhere else', () => {
  it.each([['  name: '], ['spec:'], ['# kind: '], ['metadata:']])('stays quiet on %s', (linePrefix) => {
    expect(complete('kind: Deployment\n', 0, linePrefix)).toEqual([]);
  });

  it('stays quiet on a nested kind', () => {
    expect(complete('spec:\n  sourceRef:\n    kind: \n', 2, '    kind: ')).toEqual([]);
  });
});

describe('placing the companion line', () => {
  it('replaces an existing apiVersion rather than adding a second', () => {
    const text = 'apiVersion: apps/v1\nkind: Deployment\n';

    expect(companionLine(text, 1, 'apiVersion')).toEqual({ line: 0, replace: true });
  });

  it('puts a new apiVersion above the kind being completed', () => {
    expect(companionLine('kind: Deployment\n', 0, 'apiVersion')).toEqual({ line: 0, replace: false });
  });

  it('stays inside the sub-document the cursor is in', () => {
    const text = ['apiVersion: v1', 'kind: ConfigMap', '---', 'apiVersion: apps/v1', 'kind: Deployment'].join('\n');

    // Completing the second document must not rewrite the first document's apiVersion.
    expect(companionLine(text, 4, 'apiVersion')).toEqual({ line: 3, replace: true });
  });
});
