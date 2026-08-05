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

interface Payload {
  title: string;
  name: string;
  schemaSequence: unknown[];
}

function payloadOf(text: string, uri = 'file:///repo/a.yaml'): Payload {
  const result = resolver().resolveFile(uri, text);
  expect(result).not.toBeNull();
  return JSON.parse(result!.payload);
}

describe('SchemaResolver', () => {
  it('emits one $ref per document, in document order', () => {
    const payload = payloadOf([NAMESPACE, HELM_RELEASE, DEPLOYMENT].join('---\n'));

    const definitions = 'https://core.example/v1.34.1-standalone-strict/_definitions.json';

    expect(payload.schemaSequence).toEqual([
      {
        title: 'v1 Namespace',
        name: 'v1 Namespace',
        url: definitions,
        $ref: `${definitions}#/definitions/io.k8s.api.core.v1.Namespace`,
      },
      {
        title: 'helm.toolkit.fluxcd.io/v2 HelmRelease',
        name: 'helm.toolkit.fluxcd.io/v2 HelmRelease',
        url: 'https://crd.example/helm.toolkit.fluxcd.io/helmrelease_v2.json',
        $ref: 'https://crd.example/helm.toolkit.fluxcd.io/helmrelease_v2.json',
      },
      {
        title: 'apps/v1 Deployment',
        name: 'apps/v1 Deployment',
        url: definitions,
        $ref: `${definitions}#/definitions/io.k8s.api.apps.v1.Deployment`,
      },
    ]);
  });

  it('gives each entry a url, without which it contributes no code lens', () => {
    // The lens above the document is built by walking the combined schema and collecting each
    // branch's `url`; a branch without one is invisible there.
    const [entry] = payloadOf(DEPLOYMENT).schemaSequence as Array<{ url: string }>;

    expect(entry!.url).toBe('https://core.example/v1.34.1-standalone-strict/_definitions.json');
  });

  it('labels both the wrapper and every entry, since two consumers read two different keys', () => {
    // The code lens calls getSchemaTitle (prefers `name`) against the wrapper; the status bar
    // reads yaml/get/jsonSchema, which reports only `title`, against the applied schema.
    const payload = payloadOf(DEPLOYMENT);

    expect(payload.title).toBe('apps/v1 Deployment');
    expect(payload.name).toBe('apps/v1 Deployment');
    expect(payload.schemaSequence[0]).toMatchObject({ title: 'apps/v1 Deployment', name: 'apps/v1 Deployment' });
  });

  it('summarizes a multi-kind file in the label', () => {
    expect(payloadOf([NAMESPACE, HELM_RELEASE].join('---\n')).title).toBe(
      'v1 Namespace, helm.toolkit.fluxcd.io/v2 HelmRelease',
    );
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

  it('skips a Helm template, which is not valid YAML', () => {
    // Unquoted `{{` opens a YAML flow mapping, so this genuinely does not parse.
    const text = 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\n';

    expect(resolver().resolveFile('file:///repo/tpl.yaml', text)).toBeNull();
    expect(JSON.parse(resolver({ skipGoTemplates: false }).resolveFile('file:///repo/tpl.yaml', text)!.payload)
      .schemaSequence).toHaveLength(1);
  });

  it('skips template control directives', () => {
    const text = '{{- if .Values.enabled }}\napiVersion: apps/v1\nkind: Deployment\n{{- end }}\n';

    expect(resolver().resolveFile('file:///repo/chart.yaml', text)).toBeNull();
  });

  it('keeps a resource whose braces sit inside a quoted value', () => {
    // external-secrets renders Go templates server-side; the manifest itself is valid YAML, and
    // treating it as a chart template silently strips its schema.
    const text = [
      'apiVersion: apps/v1',
      'kind: Deployment',
      'metadata:',
      '  name: web',
      'spec:',
      '  template:',
      '    data:',
      `      ca: '{{ index . "ca.crt" | toString }}'`,
    ].join('\n');

    const result = resolver().resolveFile('file:///repo/push-secret.yaml', text);

    expect(result).not.toBeNull();
    expect(result!.docs[0]!.ref?.displayName).toBe('apps/v1 Deployment');
  });

  it('lets one templated document disqualify only itself', () => {
    const text = [DEPLOYMENT, 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\n'].join(
      '---\n',
    );

    const result = resolver().resolveFile('file:///repo/mixed.yaml', text)!;

    expect(result.docs[0]!.ref?.displayName).toBe('apps/v1 Deployment');
    expect(result.docs[1]!.reason).toBe('go-template');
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

  it('answers an unknown content URI permissively rather than failing', async () => {
    expect(JSON.parse(await resolver().contentFor('kubeschema://resolved/gone/0.json'))).toEqual({
      schemaSequence: [true],
    });
  });

  it('evicts old payloads but never throws on a miss', async () => {
    const r = resolver({ cacheSize: 2 });
    const first = r.resolveFile('file:///a.yaml', DEPLOYMENT)!;
    r.resolveFile('file:///b.yaml', DEPLOYMENT);
    r.resolveFile('file:///c.yaml', DEPLOYMENT);

    expect(JSON.parse(await r.contentFor(first.contentUri)).schemaSequence).toEqual([true]);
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
