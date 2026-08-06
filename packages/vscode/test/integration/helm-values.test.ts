import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';

import {
  activateExtension,
  completionLabels,
  delay,
  findLine,
  openFixture,
  revert,
  typeWordAndAccept,
  typingOpensSuggestWidget,
  waitForDiagnostics,
} from './helpers';

async function hoverText(uri: vscode.Uri, position: vscode.Position): Promise<string> {
  const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
    'vscode.executeHoverProvider',
    uri,
    position,
  );

  return (hovers ?? [])
    .flatMap((hover) => hover.contents)
    .map((content) => (typeof content === 'string' ? content : content.value))
    .join('\n');
}

/** Open a fresh, correctly indented line inside the `values:` block and put the cursor on it. */
async function newLineInValues(editor: vscode.TextEditor): Promise<vscode.Position> {
  const last = findLine(editor.document, /^\s+replicaCount:/);
  const end = new vscode.Position(last, editor.document.lineAt(last).text.length);
  await editor.edit((edit) => edit.insert(end, '\n    '));

  const position = new vscode.Position(last + 1, 4);
  editor.selection = new vscode.Selection(position, position);
  return position;
}

/**
 * Helm chart values, end to end in a real editor.
 *
 * The chart is a directory in the fixture workspace, bound by a `# kubeschema:` comment, so none of
 * this depends on a registry being reachable — but everything downstream of the fetch is the
 * production path: the same schema merge, the same `allOf` splice, the same language server.
 */
describe('Helm chart values', () => {
  before(async () => {
    await activateExtension();
  });

  it('completes chart values inside a HelmRelease', async () => {
    // `spec.values` is `x-kubernetes-preserve-unknown-fields` in the CRD, so without the chart
    // schema spliced in the language server has nothing whatsoever to offer here.
    const editor = await openFixture('helmrelease-local-chart.yaml');
    const position = await newLineInValues(editor);

    await vscode.commands.executeCommand('type', { text: 'i' });
    await delay(1200);

    const labels = await completionLabels(editor.document.uri, position.translate(0, 1));
    await revert(editor);

    assert.ok(labels.includes('ipam'), `expected chart values among: ${labels.join(', ')}`);
    assert.ok(labels.includes('image'), `expected chart values among: ${labels.join(', ')}`);
  });

  it('offers the enum a chart declares for a value', async () => {
    const editor = await openFixture('helmrelease-local-chart.yaml');
    const last = findLine(editor.document, /^\s+replicaCount:/);
    const end = new vscode.Position(last, editor.document.lineAt(last).text.length);
    await editor.edit((edit) => edit.insert(end, '\n    ipam:\n      mode: '));
    await delay(1200);

    const position = new vscode.Position(last + 2, editor.document.lineAt(last + 2).text.length);
    const labels = await completionLabels(editor.document.uri, position);
    await revert(editor);

    assert.ok(
      labels.some((label) => label.includes('cluster-pool')),
      `expected the chart's enum values among: ${labels.join(', ')}`,
    );
  });

  it('shows the chart’s own documentation on hover', async () => {
    // The description comes from a `# --` comment in values.yaml, not from the schema — the schema
    // for this key declares only `"type": "integer"`, exactly like cilium's real one.
    const editor = await openFixture('helmrelease-local-chart.yaml');
    const line = findLine(editor.document, /^\s+replicaCount:/);

    const text = await hoverText(editor.document.uri, new vscode.Position(line, 6));

    assert.match(text, /Number of replicas to run/, `hover said: ${text}`);
  });

  it('opens the suggest widget while typing a value name', async () => {
    const editor = await openFixture('helmrelease-local-chart.yaml');
    const position = await newLineInValues(editor);

    const probe = await typingOpensSuggestWidget(editor, position, 's');

    await revert(editor);
    assert.ok(probe.opened, `no suggest widget inside values: ${JSON.stringify(probe)}`);
  });

  it('writes a key with a null default as a key, colon and all', async () => {
    // The language server picks insert text from the type and, finding none, returns the bare key.
    // A key without its `:` is not a key, so a null default has to still produce one.
    const editor = await openFixture('helmrelease-local-chart.yaml');
    const position = await newLineInValues(editor);

    const result = await typeWordAndAccept(editor, position, 'existingSsh');
    await revert(editor);

    assert.match(result.line.trim(), /^existingSshConfigSecret:/, `got "${result.line.trim()}"`);
  });

  it('does not write out a block too large to want in full', async () => {
    // Accepting `ingress` and getting its five keys is helpful; accepting a forty-key block and
    // getting all of it is not, and both come from the same mechanism — defaults on the children.
    const editor = await openFixture('helmrelease-local-chart.yaml');
    const position = await newLineInValues(editor);

    const before = editor.document.lineCount;
    const result = await typeWordAndAccept(editor, position, 'sftp');
    const added = editor.document.lineCount - before;
    await revert(editor);

    assert.match(result.line.trim(), /^sftp:/, `got "${result.line.trim()}"`);
    assert.ok(added <= 2, `accepting sftp added ${added} lines`);
  });

  it('completes a bare values file the workspace points at a chart', async () => {
    const editor = await openFixture('demo-values.yaml');

    const end = new vscode.Position(1, editor.document.lineAt(1).text.length);
    await editor.edit((edit) => edit.insert(end, '\n'));
    await delay(1200);

    const labels = await completionLabels(editor.document.uri, new vscode.Position(2, 0));
    await revert(editor);

    assert.ok(labels.includes('image'), `expected chart values among: ${labels.join(', ')}`);
    // Resource skeletons must stay out: a values file has no `kind:` either, and offering four
    // thousand of them here buries the completions the user actually wants.
    assert.ok(!labels.includes('Deployment'), 'resource templates leaked into a values file');
  });

  it('adds no diagnostics of its own', async () => {
    // The chart's schema declares `required: [replicaCount]` and `additionalProperties: false`.
    // Both are stripped, because values legitimately arrive split across a release and a ConfigMap
    // and a fragment missing half of them is normal rather than broken.
    const editor = await openFixture('demo-values.yaml');
    await editor.edit((edit) =>
      edit.insert(new vscode.Position(editor.document.lineCount - 1, 0), 'notInTheChart: true\n'),
    );
    await delay(2500);

    const diagnostics = vscode.languages.getDiagnostics(editor.document.uri);
    await revert(editor);

    assert.deepEqual(
      diagnostics.map((entry) => entry.message),
      [],
    );
  });

  it('still reports a mistake in the resource around the values', async () => {
    // The chart schema is spliced in beside the CRD schema, not over it, so the resource itself
    // must stay as validated as it was before.
    const editor = await openFixture('helmrelease-local-chart.yaml');
    const spec = findLine(editor.document, /^spec:/);
    await editor.edit((edit) =>
      edit.insert(new vscode.Position(spec + 1, 0), '  noSuchHelmReleaseField: 1\n'),
    );

    const diagnostics = await waitForDiagnostics(editor.document.uri, (all) =>
      all.some((entry) => entry.message.includes('noSuchHelmReleaseField')),
    );

    await revert(editor);
    assert.ok(diagnostics.length > 0);
  });

  it('names the chart in the label above the document', async () => {
    const editor = await openFixture('helmrelease-local-chart.yaml');

    const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>(
      'vscode.executeCodeLensProvider',
      editor.document.uri,
    );
    const titles = (lenses ?? []).map((lens) => lens.command?.title ?? '').join(' ');

    assert.match(titles, /demo/, `code lens titles were ${titles}`);
  });

  it('leaves a HelmRelease with no known chart exactly as it was', async () => {
    // The regression that matters most: the 21 tests written before this feature existed all run
    // against releases whose charts cannot be resolved, and none of them may change behaviour.
    const editor = await openFixture('helmrelease.yaml');

    const labels = await completionLabels(editor.document.uri, new vscode.Position(6, 2));

    // `valuesFrom` is already written in this fixture, and the language server does not re-offer a
    // key the document already has — so the assertion has to name one that is still missing.
    assert.ok(labels.includes('chartRef'), `HelmRelease schema fields missing: ${labels.join(', ')}`);
  });
});
