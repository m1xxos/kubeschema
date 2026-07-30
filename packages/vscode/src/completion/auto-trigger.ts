import * as vscode from 'vscode';

/** Long enough not to fire mid-burst, short enough to feel immediate. */
const DEBOUNCE_MS = 120;

/** A key position: only leading whitespace, then the word being typed. */
const KEY_POSITION = /^\s*[A-Za-z][\w.-]*$/;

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
