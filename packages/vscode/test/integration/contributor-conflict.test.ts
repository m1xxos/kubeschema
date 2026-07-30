import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';

import { activateExtension, completionLabels, findLine, openFixture, waitForDiagnostics } from './helpers';

interface YamlApi {
  registerContributor(
    scheme: string,
    requestSchema: (uri: string) => string | undefined,
    requestSchemaContent: (uri: string) => string | Promise<string>,
    label?: string,
  ): boolean;
}

/**
 * A second schema contributor, of the sort vscode-kubernetes-tools registers when it has a live
 * cluster to read schemas from.
 *
 * With two contributors the YAML extension returns an *array* of schema URIs, and the language
 * server combines them as `{allOf: [...]}`. Anything our payload declares at its top level — the
 * name, and crucially `schemaSequence` — then sits one level too deep to be seen. This is why the
 * extension worked in a clean test instance and did nothing on a machine with a cluster
 * configured, and why adding a `$schema` modeline fixed it: that path bypasses contributors.
 */
const RIVAL_SCHEME = 'rival-contributor';
const RIVAL_SCHEMA = JSON.stringify({ type: 'object', properties: { apiVersion: { type: 'string' } } });

describe('coexisting with another schema contributor', () => {
  before(async () => {
    await activateExtension();

    const yaml = vscode.extensions.getExtension<YamlApi>('redhat.vscode-yaml');
    assert.ok(yaml);
    const api = await yaml.activate();

    api.registerContributor(
      RIVAL_SCHEME,
      (uri) => (uri.endsWith('.yaml') ? `${RIVAL_SCHEME}://schema/all` : undefined),
      () => RIVAL_SCHEMA,
    );
  });

  it('still validates against the kind’s schema', async () => {
    const editor = await openFixture('helmrelease.yaml');
    const spec = findLine(editor.document, /^spec:/);
    await editor.edit((edit) => edit.insert(new vscode.Position(spec + 1, 0), '  noSuchFieldHere: 1\n'));

    const diagnostics = await waitForDiagnostics(editor.document.uri, (all) =>
      all.some((d) => d.message.includes('noSuchFieldHere')),
    );

    await vscode.commands.executeCommand('workbench.action.files.revert', editor.document.uri);
    assert.ok(diagnostics.length > 0);
  });

  it('still completes the kind’s fields', async () => {
    const editor = await openFixture('helmrelease.yaml');
    const labels = await completionLabels(editor.document.uri, new vscode.Position(findLine(editor.document, /^spec:/) + 1, 2));

    assert.ok(labels.includes('install'), `expected HelmRelease fields, got: ${labels.slice(0, 20).join(', ')}`);
  });
});
