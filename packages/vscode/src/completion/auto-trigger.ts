import * as vscode from 'vscode';

/**
 * Long enough to land after a burst of typing, short enough to feel immediate.
 *
 * The value is load-bearing. Triggering while the user is still typing opens the session against a
 * prefix that no longer exists a moment later, and the language server returns nothing for a bare
 * indented line — so the list ends up holding only VSCode's instant word-based suggestions, which
 * is how `chart:` and a URL from another tab came to be offered as if they were schema fields.
 */
const DEBOUNCE_MS = 250;

/**
 * A key position: leading whitespace, optionally a sequence dash, then the word being typed.
 *
 * The dash is not a detail. A new item in a list — `valuesFrom:` followed by `- kind: ConfigMap` —
 * is written by typing `- ` and then the first key, and leaving it out meant the list never got
 * suggestions at all. Typing there produced nothing and the item ended up written by hand as a
 * bare string, which is not even valid for the schema.
 */
const KEY_POSITION = /^\s*(-\s+)?[A-Za-z][\w.-]*$/;

/**
 * Opens the suggest widget while a YAML key is being typed.
 *
 * VSCode's own automatic path does not fire here, and it is not a configuration problem: measured
 * in a clean instance with only redhat.vscode-yaml installed, `editor.quickSuggestions` reports
 * `{other: true, comments: false, strings: true}` (the string form `"on"` behaves no differently),
 * the language server returns `optional` and `targetPath` at the cursor, and an explicit
 * `triggerSuggest` accepts them — yet typing opens nothing. That asymmetry is exactly what users
 * report as "Ctrl+Space works, typing does not".
 *
 * So the widget is opened deliberately. Scope is kept narrow on purpose: YAML only, only while a
 * word is being typed at a key position, and never while the widget is already open or a snippet
 * is being filled in.
 */
export class SuggestAutoTrigger implements vscode.Disposable {
  private readonly disposables: vscode.Disposable[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private enabled: boolean) {
    this.disposables.push(vscode.workspace.onDidChangeTextDocument((event) => this.onChange(event)));
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    if (!enabled) this.cancel();
  }

  private onChange(event: vscode.TextDocumentChangeEvent): void {
    if (!this.enabled) return;

    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document !== event.document || event.document.languageId !== 'yaml') return;

    // Only single-character insertions, which is what typing looks like. Pastes, undo, snippet
    // expansion and formatting all arrive as something else, and none of them want a popup.
    const change = event.contentChanges.length === 1 ? event.contentChanges[0] : undefined;
    if (!change || change.rangeLength !== 0 || !/^[A-Za-z]$/.test(change.text)) return;

    // Derived from the change rather than the selection: the selection is not guaranteed to have
    // been updated by the time this event fires.
    const position = change.range.start.translate(0, change.text.length);
    if (!editor.selection.isEmpty) return;

    const prefix = event.document.lineAt(position.line).text.slice(0, position.character);
    if (!KEY_POSITION.test(prefix)) return;

    // Every keystroke reschedules rather than triggers, so a burst of typing produces exactly one
    // request — issued once the word is fully typed, when the language server has a prefix it can
    // actually answer.
    this.schedule();
  }

  private schedule(): void {
    this.cancel();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void vscode.commands.executeCommand('editor.action.triggerSuggest');
    }, DEBOUNCE_MS);
  }

  private cancel(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  dispose(): void {
    this.cancel();
    for (const disposable of this.disposables) disposable.dispose();
  }
}
