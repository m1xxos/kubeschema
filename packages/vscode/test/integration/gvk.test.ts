import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';

import { activateExtension, completionLabels, delay, openFixture, revert } from './helpers';

/** Accepts the completion whose label matches, so the partner edit is applied too. */
async function acceptCompletion(
  editor: vscode.TextEditor,
  position: vscode.Position,
  label: string,
  detail?: string,
): Promise<void> {
  const list = await vscode.commands.executeCommand<vscode.CompletionList>(
    'vscode.executeCompletionItemProvider',
    editor.document.uri,
    position,
  );

  const item = (list?.items ?? []).find((candidate) => {
    const text = typeof candidate.label === 'string' ? candidate.label : candidate.label.label;
    return text === label && (detail === undefined || candidate.detail === detail);
  });
  assert.ok(item, `no completion "${label}"${detail ? ` (${detail})` : ''}`);

  const edit = new vscode.WorkspaceEdit();
  const insert = typeof item.insertText === 'string' ? item.insertText : label;
  edit.replace(editor.document.uri, item.range as vscode.Range, insert);
  for (const extra of item.additionalTextEdits ?? []) {
    if (extra.newText.endsWith('\n')) edit.insert(editor.document.uri, extra.range.start, extra.newText);
    else edit.replace(editor.document.uri, extra.range, extra.newText);
  }

  assert.ok(await vscode.workspace.applyEdit(edit));
  await delay(200);
}

describe('completing apiVersion and kind', () => {
  before(async () => {
    await activateExtension();
  });

  it('offers kinds, each labelled with its group', async () => {
    const editor = await openFixture('bare-kind.yaml');

    const labels = await completionLabels(editor.document.uri, new vscode.Position(0, 6));

    assert.ok(labels.includes('HelmRelease'), `HelmRelease missing from: ${labels.slice(0, 15).join(', ')}`);
    assert.ok(labels.includes('Deployment'));
  });

  it('writes the matching apiVersion when a kind is picked', async () => {
    // The half that makes it useful: nobody remembers `helm.toolkit.fluxcd.io/v2`.
    const editor = await openFixture('bare-kind.yaml');

    await acceptCompletion(editor, new vscode.Position(0, 6), 'HelmRelease', 'helm.toolkit.fluxcd.io/v2');

    const text = editor.document.getText();
    await revert(editor);

    assert.match(text, /apiVersion: helm\.toolkit\.fluxcd\.io\/v2/);
    assert.match(text, /kind: HelmRelease/);
    assert.ok(text.indexOf('apiVersion:') < text.indexOf('kind:'), 'apiVersion should come first');
  });

  it('narrows kinds to the group once apiVersion is written', async () => {
    const editor = await openFixture('bare-kind.yaml');
    await editor.edit((edit) => edit.insert(new vscode.Position(0, 0), 'apiVersion: apps/v1\n'));

    const labels = await completionLabels(editor.document.uri, new vscode.Position(1, 6));

    await revert(editor);
    assert.ok(labels.includes('Deployment'));
    assert.ok(!labels.includes('HelmRelease'), 'kinds from other groups leaked in');
  });

  it('offers only the apiVersions that carry the kind', async () => {
    const editor = await openFixture('bare-kind.yaml');
    await editor.edit((edit) => edit.replace(new vscode.Range(0, 0, 0, 6), 'kind: HelmRelease\napiVersion: '));

    const labels = await completionLabels(editor.document.uri, new vscode.Position(1, 12));

    await revert(editor);
    assert.ok(labels.includes('helm.toolkit.fluxcd.io/v2'));
    assert.ok(!labels.includes('apps/v1'), `unrelated groups offered: ${labels.slice(0, 10).join(', ')}`);
  });
});
