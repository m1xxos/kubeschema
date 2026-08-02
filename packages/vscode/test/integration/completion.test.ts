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
} from './helpers';

/** End of the `valuesKey:` line, i.e. inside the `valuesFrom` list item. */
const VALUES_FROM_LINE = 18;

/** Opens a fresh line inside that item and puts the cursor on it. */
async function newLineInsideValuesFrom(editor: vscode.TextEditor): Promise<vscode.Position> {
  const end = new vscode.Position(VALUES_FROM_LINE, editor.document.lineAt(VALUES_FROM_LINE).text.length);
  await editor.edit((edit) => edit.insert(end, '\n    '));

  const position = new vscode.Position(VALUES_FROM_LINE + 1, 4);
  editor.selection = new vscode.Selection(position, position);
  return position;
}

describe('completion in a real editor', () => {
  before(async () => {
    await activateExtension();
  });

  it('offers schema fields inside a list item once a letter is typed', async () => {
    const editor = await openFixture('helmrelease.yaml');
    const position = await newLineInsideValuesFrom(editor);

    // The language server returns nothing on a bare indented line; it needs a prefix to work from.
    await vscode.commands.executeCommand('type', { text: 'o' });
    await delay(800);

    const labels = await completionLabels(editor.document.uri, position.translate(0, 1));

    await revert(editor);
    assert.ok(labels.includes('optional'), `expected "optional" among: ${labels.join(', ')}`);
  });

  it('offers resource templates in an empty document', async () => {
    const editor = await openFixture('empty.yaml');

    const position = new vscode.Position(editor.document.lineCount - 1, 0);
    const labels = await completionLabels(editor.document.uri, position);

    assert.ok(labels.includes('HelmRelease'), 'HelmRelease template missing');
    assert.ok(labels.includes('Deployment'), 'Deployment template missing');
  });

  it('does not offer templates once the document has a kind', async () => {
    const editor = await openFixture('helmrelease.yaml');

    const labels = await completionLabels(editor.document.uri, new vscode.Position(6, 2));

    // `Namespace` only ever appears as a template label; the HelmRelease schema has no such field.
    assert.ok(!labels.includes('Namespace'), `templates leaked into a resource: ${labels.join(', ')}`);
  });

  it('opens the suggest widget while typing in an empty document', async () => {
    const editor = await openFixture('empty.yaml');
    const line = editor.document.lineCount - 1;

    const probe = await typingOpensSuggestWidget(editor, new vscode.Position(line, 0), 'H');

    await revert(editor);
    assert.ok(probe.opened, `no suggest widget in an empty document: ${JSON.stringify(probe)}`);
  });

  it('opens the suggest widget while typing a field name', async () => {
    // The behaviour the whole feature is judged on, and the one thing that was never tested:
    // Ctrl+Space has always worked, typing has not.
    const editor = await openFixture('helmrelease.yaml');
    const position = await newLineInsideValuesFrom(editor);

    const probe = await typingOpensSuggestWidget(editor, position, 'o');

    await revert(editor);
    assert.ok(probe.opened, `no suggest widget while typing a field name: ${JSON.stringify(probe)}`);
  });

  it('offers schema fields, not words scraped from open files', async () => {
    // The list opened but filled with word-based suggestions — `chart:`, quoted values, even a URL
    // from another tab — because every keystroke restarted the session and cancelled the language
    // server request. Typing a whole word is what exposes it.
    const editor = await openFixture('helmrelease.yaml');
    const spec = findLine(editor.document, /^spec:/);
    await editor.edit((edit) => edit.insert(new vscode.Position(spec + 1, 0), '  \n'));

    const result = await typeWordAndAccept(editor, new vscode.Position(spec + 1, 2), 'cha');
    await revert(editor);

    assert.match(result.line.trim(), /^chartRef/, `expected a schema field, got "${result.line.trim()}"`);
  });

  it('opens the suggest widget on the first key of a new list item', async () => {
    // Typing `- ` and then a key is how a list gets another entry, and it produced nothing: the
    // trigger insisted a key start right after the indent, so the dash disqualified the position.
    // The item then gets written by hand as a bare string, which the schema rejects outright.
    const editor = await openFixture('helmrelease.yaml');
    const end = new vscode.Position(VALUES_FROM_LINE, editor.document.lineAt(VALUES_FROM_LINE).text.length);
    await editor.edit((edit) => edit.insert(end, '\n  - '));

    const probe = await typingOpensSuggestWidget(editor, new vscode.Position(VALUES_FROM_LINE + 1, 4), 'k');

    await revert(editor);
    assert.ok(probe.opened, `no suggest widget after a sequence dash: ${JSON.stringify(probe)}`);
  });

  it('stops opening it when kubeschema.autoSuggest is off', async () => {
    // The escape hatch has to actually work: opening the widget on every keystroke is a real
    // change to how the editor behaves, and anyone who dislikes it needs a way out.
    const config = vscode.workspace.getConfiguration('kubeschema');
    await config.update('autoSuggest', false, vscode.ConfigurationTarget.Global);
    await delay(500);

    const editor = await openFixture('helmrelease.yaml');
    const position = await newLineInsideValuesFrom(editor);
    const probe = await typingOpensSuggestWidget(editor, position, 'o');

    await revert(editor);
    await config.update('autoSuggest', undefined, vscode.ConfigurationTarget.Global);

    assert.equal(probe.opened, false, 'the widget still opened with autoSuggest disabled');
  });
});
