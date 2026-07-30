import * as assert from 'node:assert/strict';

import * as vscode from 'vscode';

import { activateExtension, openFixture } from './helpers';

async function lensTitles(uri: vscode.Uri): Promise<string[]> {
  const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>('vscode.executeCodeLensProvider', uri);
  return (lenses ?? []).map((lens) => lens.command?.title ?? '');
}

/**
 * The schema name shown above line 1.
 *
 * A `$schema` modeline puts one there; a schema supplied through the contributor API did not,
 * which is the "there's no label at the top" report. Both paths are exercised side by side so the
 * difference is visible rather than inferred.
 */
describe('the schema label above the document', () => {
  before(async () => {
    await activateExtension();
  });

  it('appears for a schema named by a modeline', async () => {
    const editor = await openFixture('modeline.yaml');

    const titles = await lensTitles(editor.document.uri);
    assert.notDeepEqual(titles, [], 'even the modeline produced no code lens');
    assert.match(titles.join(' '), /ciliuml2announcementpolicy/);
  });

  it('appears for a schema resolved from apiVersion and kind', async () => {
    const editor = await openFixture('helmrelease.yaml');

    const titles = await lensTitles(editor.document.uri);
    assert.match(titles.join(' '), /HelmRelease/, `code lens titles were ${JSON.stringify(titles)}`);
  });
});
