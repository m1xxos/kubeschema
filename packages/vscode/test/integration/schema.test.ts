import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';

import { activateExtension, findLine, openFixture, waitForDiagnostics } from './helpers';

async function resolvedSchemaReport(): Promise<string> {
  await vscode.commands.executeCommand('kubeschema.showResolvedSchema');
  await new Promise((resolve) => setTimeout(resolve, 1000));
  return vscode.window.activeTextEditor?.document.getText() ?? '';
}

describe('schema resolution in a real editor', () => {
  before(async () => {
    await activateExtension();
  });

  it('applies the schema named by the document', async () => {
    // Its own copy of the fixture: this test dirties the file, and sharing one with the completion
    // tests made both flaky.
    const editor = await openFixture('helmrelease-label.yaml');
    const spec = findLine(editor.document, /^spec:/);
    await editor.edit((edit) => edit.insert(new vscode.Position(spec + 1, 0), '  noSuchFieldHere: 1\n'));

    // Only the HelmRelease schema constrains `spec`, so a complaint about an unknown key there
    // could not have come from anywhere else — reaching this line at all is the assertion.
    //
    // The human-readable label is asserted at the protocol level in packages/lsp-proxy instead,
    // where both of its consumers answer deterministically; here it depends on which sub-schema
    // catches the error, which makes for a flaky test.
    const diagnostics = await waitForDiagnostics(editor.document.uri, (all) =>
      all.some((d) => d.message.includes('noSuchFieldHere')),
    );
    assert.ok(diagnostics.length > 0);

    await vscode.commands.executeCommand('workbench.action.files.revert', editor.document.uri);
  });

  it('resolves a manifest whose Go template braces sit inside quoted values', async () => {
    // The regression that made external-secrets PushSecret resources lose their schema entirely.
    await openFixture('push-secret.yaml');

    const report = await resolvedSchemaReport();
    assert.match(report, /external-secrets\.io\/v1alpha1\/PushSecret/);
    assert.match(report, /pushsecret_v1alpha1\.json/);
  });

  it('gives each document of a multi-document file its own schema', async () => {
    await openFixture('multi-doc.yaml');

    const report = await resolvedSchemaReport();
    assert.match(report, /Document 0[\s\S]*\/v1\/Namespace/);
    assert.match(report, /Document 1[\s\S]*helm\.toolkit\.fluxcd\.io\/v2\/HelmRelease/);
    assert.match(report, /Document 2[\s\S]*apps\/v1\/Deployment/);
  });

  it('validates the right document of a multi-document file', async () => {
    const editor = await openFixture('multi-doc.yaml');

    // `chart` is meaningless on a Deployment and fine on a HelmRelease; putting it in the third
    // document must be flagged, which only happens if schemaSequence is applied per document.
    const deployment = findLine(editor.document, /^kind: Deployment$/);
    await editor.edit((edit) => edit.insert(new vscode.Position(deployment + 1, 0), 'chart: nope\n'));

    const diagnostics = await waitForDiagnostics(editor.document.uri, (all) =>
      all.some((d) => d.message.includes('chart')),
    );
    const complaint = diagnostics.find((d) => d.message.includes('chart'))!;

    // The line, not the message: only the third document's schema rejects `chart`, so a complaint
    // landing there is what proves schemaSequence applied per document rather than one schema to
    // the whole file.
    assert.ok(
      complaint.range.start.line > deployment,
      `expected the complaint inside the Deployment document, got line ${complaint.range.start.line}`,
    );

    await vscode.commands.executeCommand('workbench.action.files.revert', editor.document.uri);
  });

  it('leaves a real chart template alone', async () => {
    const editor = await openFixture('chart-template.yaml');

    const report = await resolvedSchemaReport();
    assert.match(report, /No schema applied/);
    assert.deepEqual(
      vscode.languages.getDiagnostics(editor.document.uri).filter((d) => d.source === 'yaml-schema'),
      [],
    );
  });
});
