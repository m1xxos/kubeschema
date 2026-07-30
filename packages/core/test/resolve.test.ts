import { describe, expect, it } from 'vitest';

import { SchemaResolver } from '../src/resolve.js';
import { SchemaIndex } from '../src/schema-index.js';
import type { SchemaIndexData } from '../src/types.js';

const DATA: SchemaIndexData = {
  schemaVersion: 3,
  generatedAt: '2026-07-30T00:00:00.000Z',
  core: {
    base: 'https://core.example',
    k8sVersion: 'v1.34.1',
    dir: '{k8sVersion}-standalone-strict',
    definitionsFile: '_definitions.json',
    defs: {
      '/v1/Namespace': 'io.k8s.api.core.v1.Namespace',
      'apps/v1/Deployment': 'io.k8s.api.apps.v1.Deployment',
    },
    clusterScoped: ['Namespace'],
  },
  crd: {
    base: 'https://crd.example',
    mirror: 'https://crd.example/mirror',
    groups: { 'helm.toolkit.fluxcd.io': { helmrelease: { k: 'HelmRelease', v: ['v2'] } } },
  },
  extras: [],
};

function resolver(options: Partial<ConstructorParameters<typeof SchemaResolver>[0]> = {}): SchemaResolver {
  return new SchemaResolver({ index: SchemaIndex.load(DATA), ...options });
}

const DEPLOYMENT = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n';
const NAMESPACE = 'apiVersion: v1\nkind: Namespace\nmetadata:\n  name: demo\n';
const HELM_RELEASE = 'apiVersion: helm.toolkit.fluxcd.io/v2\nkind: HelmRelease\nmetadata:\n  name: cert-manager\n';

function payloadOf(text: string, uri = 'file:///repo/a.yaml'): { schemaSequence: unknown[] } {
  const result = resolver().resolveFile(uri, text);
  expect(result).not.toBeNull();
  return JSON.parse(result!.payload);
}

describe('SchemaResolver', () => {
  it('emits one $ref per document, in document order', () => {
    const payload = payloadOf([NAMESPACE, HELM_RELEASE, DEPLOYMENT].join('---\n'));

    expect(payload.schemaSequence).toEqual([
      {
        name: 'v1 Namespace',
        $ref: 'https://core.example/v1.34.1-standalone-strict/_definitions.json#/definitions/io.k8s.api.core.v1.Namespace',
      },
      {
        name: 'helm.toolkit.fluxcd.io/v2 HelmRelease',
        $ref: 'https://crd.example/helm.toolkit.fluxcd.io/helmrelease_v2.json',
      },
      {
        name: 'apps/v1 Deployment',
        $ref: 'https://core.example/v1.34.1-standalone-strict/_definitions.json#/definitions/io.k8s.api.apps.v1.Deployment',
      },
    ]);
  });

  it('names each entry so the code lens reads the kind, not the schema filename', () => {
    // getSchemaTitle reads `name` off whichever schema ends up applied, so it has to be on the
    // sequence entry — the wrapper is gone by then.
    const [entry] = payloadOf(DEPLOYMENT).schemaSequence as Array<{ name: string }>;

    expect(entry!.name).toBe('apps/v1 Deployment');
  });

  it('uses a permissive `true` for a resource it cannot resolve, not a guessed URL', () => {
    const payload = payloadOf('apiVersion: made.up/v1\nkind: Nonsense\n');

    expect(payload.schemaSequence).toEqual([true]);
  });

  it('keeps resolvable neighbours when one document is unknown', () => {
    const payload = payloadOf([DEPLOYMENT, 'apiVersion: made.up/v1\nkind: Nonsense\n'].join('---\n'));

    expect(payload.schemaSequence).toHaveLength(2);
    expect(payload.schemaSequence[1]).toBe(true);
  });

  it('returns null for YAML that is not Kubernetes at all', () => {
    expect(resolver().resolveFile('file:///repo/ci.yaml', 'name: build\non: push\n')).toBeNull();
  });

  it('returns null when the file is ignored', () => {
    const ignoring = resolver({ ignore: (uri) => uri.includes('/charts/') });

    expect(ignoring.resolveFile('file:///repo/charts/x.yaml', DEPLOYMENT)).toBeNull();
    expect(ignoring.resolveFile('file:///repo/apps/x.yaml', DEPLOYMENT)).not.toBeNull();
  });

  it('skips Go-templated documents', () => {
    const text = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\n';

    expect(resolver().resolveFile('file:///repo/tpl.yaml', text)).toBeNull();
    expect(JSON.parse(resolver({ skipGoTemplates: false }).resolveFile('file:///repo/tpl.yaml', text)!.payload)
      .schemaSequence).toHaveLength(1);
  });

  it('keeps the content URI stable while the body is edited', () => {
    const r = resolver();
    const before = r.resolveFile('file:///a.yaml', DEPLOYMENT)!;
    const after = r.resolveFile('file:///a.yaml', `${DEPLOYMENT}spec:\n  replicas: 3\n`)!;

    expect(after.contentUri).toBe(before.contentUri);
  });

  it('changes the content URI when a kind changes, which is what forces a re-resolve', () => {
    const r = resolver();
    const deployment = r.resolveFile('file:///a.yaml', DEPLOYMENT)!;
    const namespace = r.resolveFile('file:///a.yaml', NAMESPACE)!;

    expect(namespace.contentUri).not.toBe(deployment.contentUri);
  });

  it('gives different documents different content URIs even for the same kind', () => {
    const r = resolver();

    expect(r.resolveFile('file:///a.yaml', DEPLOYMENT)!.contentUri).not.toBe(
      r.resolveFile('file:///b.yaml', DEPLOYMENT)!.contentUri,
    );
  });

  it('serves payloads back by content URI', () => {
    const r = resolver();
    const result = r.resolveFile('file:///a.yaml', DEPLOYMENT)!;

    expect(r.contentFor(result.contentUri)).toBe(result.payload);
  });

  it('answers an unknown content URI permissively rather than failing', () => {
    expect(JSON.parse(resolver().contentFor('kubeschema://resolved/gone/0.json'))).toEqual({
      schemaSequence: [true],
    });
  });

  it('evicts old payloads but never throws on a miss', () => {
    const r = resolver({ cacheSize: 2 });
    const first = r.resolveFile('file:///a.yaml', DEPLOYMENT)!;
    r.resolveFile('file:///b.yaml', DEPLOYMENT);
    r.resolveFile('file:///c.yaml', DEPLOYMENT);

    expect(JSON.parse(r.contentFor(first.contentUri)).schemaSequence).toEqual([true]);
  });

  it('reports why each document went unresolved', () => {
    const result = resolver().resolveFile(
      'file:///a.yaml',
      [DEPLOYMENT, '# nothing here\n', 'apiVersion: made.up/v1\nkind: Nonsense\n'].join('---\n'),
    )!;

    expect(result.docs.map((d) => d.reason)).toEqual([undefined, 'empty', 'unknown-gvk']);
    expect(result.docs[0]!.ref?.displayName).toBe('apps/v1 Deployment');
  });
});
