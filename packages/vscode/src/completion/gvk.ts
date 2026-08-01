import { companionLine, completeGvk, type SchemaIndex } from '@kubeschema/core';
import * as vscode from 'vscode';

/**
 * Values for `apiVersion:` and `kind:`.
 *
 * The schema cannot help here — until both fields exist, no schema applies — so the values come
 * from the index. Choosing a kind also writes the matching `apiVersion`, because otherwise the
 * user is left looking up `helm.toolkit.fluxcd.io/v2` by hand, which is the part nobody remembers.
 */
export class GvkCompletionProvider implements vscode.CompletionItemProvider {
  constructor(private index: SchemaIndex) {}

  update(index: SchemaIndex): void {
    this.index = index;
  }

  provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.CompletionItem[] | undefined {
    const text = document.getText();
    const linePrefix = document.lineAt(position.line).text.slice(0, position.character);

    const completions = completeGvk(this.index, { text, line: position.line, linePrefix });
    if (completions.length === 0) return undefined;

    // Replace whatever has been typed after the colon, so re-triggering does not append.
    const valueStart = linePrefix.indexOf(':') + 1;
    const written = linePrefix.slice(valueStart);
    const leading = written.length - written.trimStart().length;
    const range = new vscode.Range(position.line, valueStart + leading, position.line, position.character);
    // `kind:` with nothing after it is a normal thing to have typed, and YAML needs the space.
    const separator = leading === 0 ? ' ' : '';

    return completions.map((completion) => {
      const item = new vscode.CompletionItem(completion.label, vscode.CompletionItemKind.EnumMember);
      item.detail = completion.detail;
      item.insertText = `${separator}${completion.value}`;
      item.range = range;
      // Ahead of the schema's own suggestions and of any word-based leftovers.
      item.sortText = `0${completion.detail ?? ''}${completion.label}`;
      item.filterText = `${completion.label} ${completion.detail ?? ''}`;

      if (completion.companion) {
        const placement = companionLine(text, position.line, completion.companion.key);
        const line = Math.min(placement.line, document.lineCount - 1);
        const edit = placement.replace
          ? vscode.TextEdit.replace(
              document.lineAt(line).range,
              `${completion.companion.key}: ${completion.companion.value}`,
            )
          : vscode.TextEdit.insert(
              new vscode.Position(placement.line, 0),
              `${completion.companion.key}: ${completion.companion.value}\n`,
            );

        item.additionalTextEdits = [edit];
        item.documentation = new vscode.MarkdownString(
          `Also writes \`${completion.companion.key}: ${completion.companion.value}\`.`,
        );
      }

      return item;
    });
  }
}
