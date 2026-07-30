import * as assert from 'node:assert/strict';
import * as path from 'node:path';

import * as vscode from 'vscode';

// Compiled to dist-test/, so the fixtures sit one level up.
export const FIXTURES = path.resolve(__dirname, '../test/fixtures');

export const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function openFixture(name: string): Promise<vscode.TextEditor> {
  const document = await vscode.workspace.openTextDocument(path.join(FIXTURES, name));
  const editor = await vscode.window.showTextDocument(document, { preview: false });
  // The language server resolves the schema asynchronously after didOpen.
  await delay(1500);
  return editor;
}

export async function activateExtension(): Promise<void> {
  // Checked explicitly: without it every schema assertion fails with an empty string, which reads
  // like a resolution bug rather than a missing dependency.
  const yaml = vscode.extensions.getExtension('redhat.vscode-yaml');
  assert.ok(yaml, 'redhat.vscode-yaml is not installed in the test instance');
  await yaml.activate();

  const extension = vscode.extensions.getExtension('m1xxos.kubeschema');
  assert.ok(extension, 'kubeschema extension is not installed in the test instance');
  await extension.activate();

  // The language server starts lazily and the first schema is fetched over the network, so warm it
  // up on a throwaway document rather than letting whichever test runs first absorb the latency.
  const warmup = await vscode.workspace.openTextDocument({
    language: 'yaml',
    content: 'apiVersion: apps/v1\nkind: Deployment\nnoSuchFieldHere: 1\n',
  });
  await vscode.window.showTextDocument(warmup, { preview: true });
  await waitForDiagnostics(warmup.uri, (all) => all.some((d) => d.message.includes('noSuchFieldHere')), 45_000);

  // Leaving it open would steal focus from whichever editor a test then types into.
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await delay(300);
}

/** Diagnostics from the YAML language server, once it has published something. */
export async function waitForDiagnostics(
  uri: vscode.Uri,
  predicate: (diagnostics: vscode.Diagnostic[]) => boolean,
  timeoutMs = 30_000,
): Promise<vscode.Diagnostic[]> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const diagnostics = vscode.languages.getDiagnostics(uri);
    if (predicate(diagnostics)) return diagnostics;
    await delay(250);
  }

  throw new Error(
    `timed out waiting for diagnostics on ${uri.fsPath}; last seen: ${JSON.stringify(
      vscode.languages.getDiagnostics(uri).map((d) => d.message),
    )}`,
  );
}

/** First line matching `pattern`. Tests locate positions by content, not by hardcoded numbers. */
export function findLine(document: vscode.TextDocument, pattern: RegExp, from = 0): number {
  for (let line = from; line < document.lineCount; line++) {
    if (pattern.test(document.lineAt(line).text)) return line;
  }
  throw new Error(`no line matching ${pattern} after line ${from} in ${document.uri.fsPath}`);
}

export async function completionLabels(
  uri: vscode.Uri,
  position: vscode.Position,
): Promise<string[]> {
  const list = await vscode.commands.executeCommand<vscode.CompletionList>(
    'vscode.executeCompletionItemProvider',
    uri,
    position,
  );
  return (list?.items ?? []).map((item) => (typeof item.label === 'string' ? item.label : item.label.label));
}

/**
 * Whether typing `text` makes the suggest widget open on its own.
 *
 * The widget's visibility is not exposed to extensions, so this measures it by consequence:
 * accepting the selected suggestion only changes the document when the widget was actually open.
 * That turns "do completions appear while typing" — the whole point of the feature — into an
 * ordinary assertion instead of something only a human watching the screen can judge.
 */
export interface TypingProbe {
  opened: boolean;
  /** The line as it stood after typing, before accepting. */
  lineAfterTyping: string;
  /** The line after accepting, which differs only if the widget was open. */
  lineAfterAccept: string;
  /** What the providers had to offer at that moment, for when `opened` is false. */
  available: string[];
}

/**
 * Types `text` one character at a time, the way a person does, then accepts whatever is selected.
 *
 * Typing character by character matters: an auto-trigger that fires on every keystroke restarts
 * the suggest session each time and cancels the language server request still in flight, leaving
 * only VSCode's instant word-based suggestions. Sending the whole word at once never reproduces
 * that.
 */
export async function typeWordAndAccept(
  editor: vscode.TextEditor,
  position: vscode.Position,
  word: string,
  retrigger = false,
): Promise<{ line: string; accepted: boolean }> {
  const focused = await vscode.window.showTextDocument(editor.document, { preview: false });
  focused.selection = new vscode.Selection(position, position);
  await delay(400);

  for (const character of word) {
    await vscode.commands.executeCommand('type', { text: character });
    await delay(120);
  }
  await delay(1500);

  // Stands in for the user pressing Ctrl+Space after typing, to tell "the items never arrived"
  // apart from "the session started before they were available".
  if (retrigger) {
    await vscode.commands.executeCommand('editor.action.triggerSuggest');
    await delay(1500);
  }

  const before = editor.document.getText();
  await vscode.commands.executeCommand('acceptSelectedSuggestion');
  await delay(400);

  return {
    line: editor.document.lineAt(position.line).text,
    accepted: editor.document.getText() !== before,
  };
}

export async function typingOpensSuggestWidget(
  editor: vscode.TextEditor,
  position: vscode.Position,
  text: string,
): Promise<TypingProbe> {
  // `type` goes to whichever editor has focus, so make sure that is this one — otherwise the
  // keystroke lands nowhere and the probe silently measures an empty document.
  const focused = await vscode.window.showTextDocument(editor.document, { preview: false });
  focused.selection = new vscode.Selection(position, position);

  // Let any programmatic edit settle first: VSCode cancels a suggest session on document change,
  // and typing into a buffer it has not finished processing measures nothing.
  await delay(400);

  await vscode.commands.executeCommand('type', { text });

  // Longer than editor.quickSuggestionsDelay, plus room for the language server round trip.
  await delay(1500);

  const typedAt = position.translate(0, text.length);
  const lineAfterTyping = editor.document.lineAt(typedAt.line).text;
  const available = await completionLabels(editor.document.uri, typedAt);

  const before = editor.document.getText();
  await vscode.commands.executeCommand('acceptSelectedSuggestion');
  await delay(400);

  return {
    opened: editor.document.getText() !== before,
    lineAfterTyping,
    lineAfterAccept: editor.document.lineAt(typedAt.line).text,
    available: available.slice(0, 10),
  };
}

/** Undo everything a test typed, so fixtures are not left dirty for the next one. */
export async function revert(editor: vscode.TextEditor): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.files.revert', editor.document.uri);
  await delay(200);
}
