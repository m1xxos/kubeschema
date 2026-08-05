import { describe, expect, it } from 'vitest';

import { ChartIndex } from '../src/helm/chart-index.js';
import { parseChartDirective, scanValuesSites } from '../src/helm/chart-ref.js';
import { chartKey, chartLabel } from '../src/helm/chart.js';

/**
 * Every fixture here is copied verbatim from a real GitOps repository rather than written to suit
 * the parser. The awkward parts — an omitted namespace, a namespace kustomize rewrites, a `kind:
 * HelmRelease` that is not a HelmRelease — are the whole point.
 */

const TRAEFIK_REPOSITORY = `apiVersion: source.toolkit.fluxcd.io/v1
kind: HelmRepository
metadata:
  name: traefik
  namespace: flux-system
spec:
  interval: 1h
  url: https://traefik.github.io/charts
`;

const TRAEFIK_RELEASE = `apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: traefik
  namespace: traefik
spec:
  interval: 10m
  chart:
    spec:
      chart: traefik
      version: '40.2.0'
      sourceRef:
        kind: HelmRepository
        name: traefik
        namespace: traefik
  targetNamespace: traefik
  valuesFrom:
  - kind: ConfigMap
    name: traefik-values
`;

const TRAEFIK_KUSTOMIZATION = `apiVersion: kustomize.config.k8s.io/v1beta1
kind: Kustomization
namespace: traefik
resources:
- repository.yaml
- release.yaml
configMapGenerator:
- name: traefik-values
  files:
  - values.yaml=traefik-values.yaml
configurations:
- kustomizeconfig.yaml
`;

const CILIUM_REPOSITORY = `---
apiVersion: source.toolkit.fluxcd.io/v1
kind: HelmRepository
metadata:
  name: cilium
spec:
  interval: 1h
  url: https://helm.cilium.io/
`;

const CILIUM_RELEASE = `---
apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: cilium
spec:
  interval: 20m
  chart:
    spec:
      chart: cilium
      version: 1.19.5
      sourceRef:
        kind: HelmRepository
        name: cilium
  targetNamespace: kube-system
  valuesFrom:
  - kind: ConfigMap
    name: cilium-values
    valuesKey: values.yaml
`;

const DRAGONFLY_REPOSITORY = `apiVersion: source.toolkit.fluxcd.io/v1
kind: OCIRepository
metadata:
  name: dragonfly-operator
  namespace: dragonfly-operator-system
spec:
  interval: 30m
  layerSelector:
    mediaType: "application/vnd.cncf.helm.chart.content.v1.tar+gzip"
    operation: copy
  url: oci://ghcr.io/dragonflydb/dragonfly-operator/helm/dragonfly-operator
  ref:
    semver: ">= v1.4.0"
`;

const DRAGONFLY_RELEASE = `apiVersion: helm.toolkit.fluxcd.io/v2
kind: HelmRelease
metadata:
  name: dragonfly-operator
  namespace: dragonfly-operator-system
spec:
  interval: 10m
  chartRef:
    kind: OCIRepository
    name: dragonfly-operator
  values:
    serviceMonitor:
      enabled: true
`;

/** kustomize's own config: mentions `kind: HelmRelease`, but only inside a fieldSpec. */
const KUSTOMIZE_CONFIG = `nameReference:
- kind: ConfigMap
  version: v1
  fieldSpecs:
  - path: spec/valuesFrom/name
    kind: HelmRelease
`;

/** A kro definition that patches HelmReleases. Its own kind is something else entirely. */
const KRO_DEFINITION = `apiVersion: kro.run/v1alpha1
kind: ResourceGraphDefinition
metadata:
  name: clusters.homelab.example
spec:
  resources:
  - id: release
    template:
      apiVersion: helm.toolkit.fluxcd.io/v2
      kind: HelmRelease
      spec:
        chart:
          spec:
            chart: cilium
`;

function index(files: Record<string, string>): ChartIndex {
  const chartIndex = new ChartIndex();
  for (const [uri, text] of Object.entries(files)) chartIndex.addFile(uri, text);
  return chartIndex;
}

describe('scanValuesSites', () => {
  it('finds the values path and the pending source of a HelmRelease', () => {
    const [entry] = scanValuesSites(CILIUM_RELEASE);

    expect(entry?.sites).toHaveLength(1);
    expect(entry!.sites[0]!.valuesPath).toEqual(['spec', 'values']);
    expect(entry!.sites[0]!.pending).toEqual({
      sourceRef: { kind: 'HelmRepository', name: 'cilium', namespace: undefined },
      chart: 'cilium',
      version: '1.19.5',
    });
  });

  it('reads valuesFrom names, which is how a generated ConfigMap is linked back', () => {
    const [entry] = scanValuesSites(CILIUM_RELEASE);

    expect(entry?.valuesFrom).toEqual(['cilium-values']);
  });

  it('handles chartRef, where the chart name lives on the OCIRepository', () => {
    const [entry] = scanValuesSites(DRAGONFLY_RELEASE);

    expect(entry!.sites[0]!.pending).toEqual({
      sourceRef: {
        kind: 'OCIRepository',
        name: 'dragonfly-operator',
        namespace: undefined,
      },
      chart: undefined,
      version: undefined,
    });
  });

  it('ignores a kind: HelmRelease that is only a kustomize fieldSpec', () => {
    expect(scanValuesSites(KUSTOMIZE_CONFIG)).toEqual([]);
  });

  it('ignores a HelmRelease nested inside another resource', () => {
    expect(scanValuesSites(KRO_DEFINITION)).toEqual([]);
  });

  it('reads an ArgoCD Application, whose repository is stated inline', () => {
    const text = `apiVersion: argoproj.io/v1alpha1
kind: Application
metadata:
  name: traefik
spec:
  source:
    chart: traefik
    repoURL: https://traefik.github.io/charts
    targetRevision: 37.0.0
    helm:
      valuesObject:
        logs:
          general:
            level: DEBUG
`;
    const [entry] = scanValuesSites(text);

    expect(entry!.sites[0]!.valuesPath).toEqual(['spec', 'source', 'helm', 'valuesObject']);
    expect(entry!.sites[0]!.location).toEqual({
      type: 'http',
      repoUrl: 'https://traefik.github.io/charts',
      chart: 'traefik',
      version: '37.0.0',
    });
  });
});

describe('ChartIndex', () => {
  it('resolves a sourceRef to its repository URL', () => {
    const location = resolveFirst(
      index({ 'file:///cilium/repository.yaml': CILIUM_REPOSITORY }),
      CILIUM_RELEASE,
    );

    expect(location).toEqual({
      type: 'http',
      repoUrl: 'https://helm.cilium.io/',
      chart: 'cilium',
      version: '1.19.5',
    });
  });

  it('resolves across a namespace kustomize rewrites after the fact', () => {
    // The repository file says `flux-system`; the release asks for `traefik`, because the
    // kustomization overlays a namespace onto both. Neither namespace matches, and the answer
    // still has to be the traefik chart repo.
    const location = resolveFirst(
      index({ 'file:///traefik/repository.yaml': TRAEFIK_REPOSITORY }),
      TRAEFIK_RELEASE,
    );

    expect(location).toEqual({
      type: 'http',
      repoUrl: 'https://traefik.github.io/charts',
      chart: 'traefik',
      version: '40.2.0',
    });
  });

  it('refuses to guess when two repositories share a name but not a URL', () => {
    const chartIndex = index({
      'file:///a/repository.yaml': TRAEFIK_REPOSITORY,
      'file:///b/repository.yaml': TRAEFIK_REPOSITORY.replace(
        'https://traefik.github.io/charts',
        'https://example.invalid/charts',
      ).replace('namespace: flux-system', 'namespace: other'),
    });

    expect(resolveFirst(chartIndex, TRAEFIK_RELEASE)).toBeUndefined();
  });

  it('takes the version from an OCIRepository when the release carries none', () => {
    const location = resolveFirst(
      index({ 'file:///dragonfly/repository.yaml': DRAGONFLY_REPOSITORY }),
      DRAGONFLY_RELEASE,
    );

    expect(location).toEqual({
      type: 'oci',
      ref: 'oci://ghcr.io/dragonflydb/dragonfly-operator/helm/dragonfly-operator',
      version: '>= v1.4.0',
    });
  });

  it('links a bare values file to its chart through kustomize and valuesFrom', () => {
    // Nothing inside `traefik-values.yaml` mentions traefik. The chain is: configMapGenerator
    // turns the file into `traefik-values`, and the release names that in `valuesFrom`.
    const chartIndex = index({
      'file:///traefik/repository.yaml': TRAEFIK_REPOSITORY,
      'file:///traefik/release.yaml': TRAEFIK_RELEASE,
      'file:///traefik/kustomization.yaml': TRAEFIK_KUSTOMIZATION,
    });

    expect(chartIndex.resolveValuesFile('file:///traefik/traefik-values.yaml')).toEqual({
      type: 'http',
      repoUrl: 'https://traefik.github.io/charts',
      chart: 'traefik',
      version: '40.2.0',
    });
  });

  it('does not claim an unrelated file in the same directory', () => {
    const chartIndex = index({
      'file:///traefik/repository.yaml': TRAEFIK_REPOSITORY,
      'file:///traefik/release.yaml': TRAEFIK_RELEASE,
      'file:///traefik/kustomization.yaml': TRAEFIK_KUSTOMIZATION,
    });

    expect(chartIndex.resolveValuesFile('file:///traefik/kustomizeconfig.yaml')).toBeUndefined();
  });

  it('forgets a repository when its file stops declaring one', () => {
    const chartIndex = index({ 'file:///cilium/repository.yaml': CILIUM_REPOSITORY });
    expect(resolveFirst(chartIndex, CILIUM_RELEASE)).toBeDefined();

    chartIndex.addFile('file:///cilium/repository.yaml', '# emptied\n');

    expect(resolveFirst(chartIndex, CILIUM_RELEASE)).toBeUndefined();
  });
});

describe('parseChartDirective', () => {
  it('reads an explicit chart override', () => {
    expect(parseChartDirective('# kubeschema: chart=cilium version=1.18.6 repo=https://helm.cilium.io/\n')).toEqual({
      type: 'http',
      repoUrl: 'https://helm.cilium.io/',
      chart: 'cilium',
      version: '1.18.6',
    });
  });

  it('reads an OCI reference, where no separate repo is needed', () => {
    expect(parseChartDirective('# kubeschema: chart=oci://ghcr.io/grafana/x version=5.22.2\n')).toEqual({
      type: 'oci',
      ref: 'oci://ghcr.io/grafana/x',
      version: '5.22.2',
    });
  });

  it('resolves a vendored chart path against the file that names it', () => {
    // The shape a repository uses when it carries its own fork of a chart.
    expect(
      parseChartDirective('# kubeschema: chart=./charts/demo\n', 'file:///repo/apps/release.yaml'),
    ).toEqual({ type: 'local', path: '/repo/apps/charts/demo' });

    expect(
      parseChartDirective('# kubeschema: chart=../../assets/vault\n', 'file:///repo/a/b/release.yaml'),
    ).toEqual({ type: 'local', path: '/repo/assets/vault' });
  });

  it('ignores an ordinary comment', () => {
    expect(parseChartDirective('# just a note about kubeschema\n')).toBeUndefined();
  });
});

describe('chartKey', () => {
  it('is stable across a trailing slash, which repository URLs are inconsistent about', () => {
    const withSlash = chartKey({ type: 'http', repoUrl: 'https://helm.cilium.io/', chart: 'cilium', version: '1.19.5' });
    const without = chartKey({ type: 'http', repoUrl: 'https://helm.cilium.io', chart: 'cilium', version: '1.19.5' });

    expect(withSlash).toBe(without);
  });

  it('changes when the version changes, because the content URI embeds it', () => {
    const a = chartKey({ type: 'http', repoUrl: 'https://helm.cilium.io', chart: 'cilium', version: '1.19.5' });
    const b = chartKey({ type: 'http', repoUrl: 'https://helm.cilium.io', chart: 'cilium', version: '1.18.6' });

    expect(a).not.toBe(b);
  });

  it('labels an OCI chart by its last path segment', () => {
    expect(
      chartLabel({ type: 'oci', ref: 'oci://ghcr.io/grafana/helm-charts/grafana-operator', version: '5.22.2' }),
    ).toBe('grafana-operator 5.22.2');
  });
});

function resolveFirst(chartIndex: ChartIndex, releaseText: string) {
  const [entry] = scanValuesSites(releaseText);
  return chartIndex.resolve(entry!.sites[0]!, entry!.namespace);
}
