import { describe, expect, it } from 'vitest';

import { normalizeApiVersion, scanDocumentsAccurate, scanDocumentsFast } from '../src/parse.js';

const scanners = [
  ['fast', scanDocumentsFast],
  ['accurate', scanDocumentsAccurate],
] as const;

describe.each(scanners)('scanDocuments%s', (_name, scan) => {
  it('reads apiVersion and kind from a single document', () => {
    const { docs } = scan('apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\n');

    expect(docs).toHaveLength(1);
    expect(docs[0]!.gvk).toEqual({ group: 'apps', version: 'v1', kind: 'Deployment' });
  });

  it('handles the core group, which has no slash', () => {
    const { docs } = scan('apiVersion: v1\nkind: ConfigMap\n');

    expect(docs[0]!.gvk).toEqual({ group: '', version: 'v1', kind: 'ConfigMap' });
  });

  it('splits multi-document files and indexes them from zero', () => {
    const text = [
      'apiVersion: v1',
      'kind: Namespace',
      '---',
      'apiVersion: helm.toolkit.fluxcd.io/v2',
      'kind: HelmRelease',
      '---',
      'apiVersion: source.toolkit.fluxcd.io/v1',
      'kind: HelmRepository',
    ].join('\n');

    const { docs } = scan(text);

    expect(docs.map((d) => d.index)).toEqual([0, 1, 2]);
    expect(docs.map((d) => d.kind)).toEqual(['Namespace', 'HelmRelease', 'HelmRepository']);
  });

  it('does not emit a phantom document for a leading separator', () => {
    const { docs } = scan('---\napiVersion: v1\nkind: Secret\n');

    expect(docs).toHaveLength(1);
    expect(docs[0]!.kind).toBe('Secret');
  });

  it('strips quotes around values', () => {
    const { docs } = scan('apiVersion: "cilium.io/v2alpha1"\nkind: CiliumL2AnnouncementPolicy\n');

    expect(docs[0]!.gvk).toEqual({
      group: 'cilium.io',
      version: 'v2alpha1',
      kind: 'CiliumL2AnnouncementPolicy',
    });
  });

  it('ignores nested kind keys', () => {
    const text = [
      'apiVersion: helm.toolkit.fluxcd.io/v2',
      'kind: HelmRelease',
      'spec:',
      '  chart:',
      '    spec:',
      '      sourceRef:',
      '        kind: HelmRepository',
    ].join('\n');

    expect(scan(text).docs[0]!.kind).toBe('HelmRelease');
  });

  it('tolerates a half-typed buffer', () => {
    const { docs } = scan('apiVersion: apps/v1\nkin');

    expect(docs[0]!.kind).toBeUndefined();
    expect(docs[0]!.gvk).toBeUndefined();
  });

  it('survives CRLF and a BOM', () => {
    const { docs } = scan('﻿apiVersion: v1\r\nkind: Service\r\n');

    expect(docs[0]!.gvk).toEqual({ group: '', version: 'v1', kind: 'Service' });
  });

  it('flags braces without deciding what they mean', () => {
    const { docs } = scan('apiVersion: v1\nkind: Service\nmetadata:\n  name: {{ .Release.Name }}\n');

    expect(docs[0]!.hasBraces).toBe(true);
  });

  it('flags braces inside a quoted value too, though that is valid YAML', () => {
    // external-secrets writes Go template expressions in quoted values as a supported feature.
    const { docs } = scan(
      'apiVersion: external-secrets.io/v1alpha1\nkind: PushSecret\nspec:\n  template:\n    data:\n      ca: \'{{ index . "ca.crt" }}\'\n',
    );

    expect(docs[0]!.hasBraces).toBe(true);
    expect(docs[0]!.gvk?.kind).toBe('PushSecret');
  });

  it('flags Flux postBuild substitutions', () => {
    const { docs } = scan('apiVersion: v1\nkind: Namespace\nmetadata:\n  name: ${CLUSTER_NAME}\n');

    expect(docs[0]!.hasSubstitution).toBe(true);
    expect(docs[0]!.hasBraces).toBe(false);
  });

  it('marks an empty document as empty', () => {
    expect(scan('# just a comment\n').docs[0]!.isEmpty).toBe(true);
  });
});

describe('scanDocumentsFast', () => {
  it('is not fooled by a separator inside a block scalar', () => {
    // Block scalar content is always indented deeper than its key, so column-0 anchoring
    // keeps an embedded `---` from splitting the document.
    const text = [
      'apiVersion: v1',
      'kind: ConfigMap',
      'data:',
      '  nested.yaml: |',
      '    ---',
      '    apiVersion: apps/v1',
      '    kind: Deployment',
    ].join('\n');

    const { docs } = scanDocumentsFast(text);

    expect(docs).toHaveLength(1);
    expect(docs[0]!.kind).toBe('ConfigMap');
  });

  it('records line ranges for each document', () => {
    const { docs } = scanDocumentsFast('apiVersion: v1\nkind: Namespace\n---\napiVersion: v1\nkind: Secret\n');

    expect(docs[0]!.startLine).toBe(0);
    expect(docs[1]!.startLine).toBe(3);
  });
});

describe('normalizeApiVersion', () => {
  it.each([
    ['apps/v1', 'Deployment', { group: 'apps', version: 'v1', kind: 'Deployment' }],
    ['v1', 'Pod', { group: '', version: 'v1', kind: 'Pod' }],
    ['cilium.io/v2alpha1', 'CiliumEndpoint', { group: 'cilium.io', version: 'v2alpha1', kind: 'CiliumEndpoint' }],
  ])('%s + %s', (apiVersion, kind, expected) => {
    expect(normalizeApiVersion(apiVersion, kind)).toEqual(expected);
  });

  it.each([
    ['apps/v1', undefined, 'no kind'],
    ['', 'Pod', 'empty apiVersion'],
    ['a/b/c', 'Pod', 'two slashes'],
    ['/v1', 'Pod', 'empty group'],
    ['{{ .Values.api }}', 'Pod', 'Go template'],
    ['${API_VERSION}', 'Pod', 'substitution'],
  ] as Array<[string, string | undefined, string]>)('rejects %s (%s)', (apiVersion, kind) => {
    expect(normalizeApiVersion(apiVersion, kind)).toBeUndefined();
  });
});
