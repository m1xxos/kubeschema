import { docAtLine, scanDocumentsFast, type TemplateProvider, type TemplateSuggestion } from '@kubeschema/core';
import * as vscode from 'vscode';

// Deliberately registered with no trigger characters. An earlier version registered every letter,
// hoping to force the suggest widget open on each keystroke. It does the opposite: VSCode passes
// `completionOptions.providerFilter` when a trigger character fires, so only the providers that
// registered that character are asked — which meant every letter started a session that queried
// this provider alone, got nothing back for a document that already has a `kind:`, and showed no
// widget at all.

/**
 * Offers whole-resource skeletons while a document is still empty.
 *
 * This covers the gap the schema itself cannot: no schema applies until `apiVersion` and `kind`
 * exist, which is exactly the moment help is most useful. Once a kind is present this provider
 * goes quiet and the schema takes over.
 */
export class TemplateCompletionProvider implements vscode.CompletionItemProvider {
  private items: vscode.CompletionItem[] | undefined;

  constructor(
    private provider: TemplateProvider,
    private enabled = true,
    /**
     * Documents that are values files rather than manifests.
     *
     * A chart's values file has no `kind:` either, which is the only signal this provider has —
     * so without this it answers a request for chart values with four thousand resource
     * skeletons, burying the completions the user came for.
     */
    private readonly isValuesFile: (document: vscode.TextDocument) => boolean = () => false,
  ) {}

  /** Called when settings change the index or style. */
  update(provider: TemplateProvider, enabled: boolean): void {
    this.provider = provider;
    this.enabled = enabled;
    this.items = undefined;
  }

  /** All suggestions, for the "Insert Resource…" quick pick. */
  suggestions(): TemplateSuggestion[] {
    return this.provider.list();
  }

  provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
  ): vscode.CompletionItem[] | undefined {
    if (!this.enabled || this.isValuesFile(document)) return undefined;

    const doc = docAtLine(scanDocumentsFast(document.getText()), position.line);
    if (!doc || doc.kind !== undefined) return undefined;

    // Only at the start of a line: mid-line the user is writing a value, not a new resource.
    const linePrefix = document.lineAt(position.line).text.slice(0, position.character);
    if (!/^\s*[A-Za-z]*$/.test(linePrefix)) return undefined;

    return this.buildItems();
  }

  private buildItems(): vscode.CompletionItem[] {
    if (this.items) return this.items;

    this.items = this.provider.list().map((suggestion) => toCompletionItem(suggestion));
    return this.items;
  }
}

function toCompletionItem(suggestion: TemplateSuggestion): vscode.CompletionItem {
  const item = new vscode.CompletionItem(suggestion.label, vscode.CompletionItemKind.Snippet);

  item.detail = suggestion.detail;
  item.insertText = new vscode.SnippetString(suggestion.snippet);
  item.documentation = new vscode.MarkdownString(
    [suggestion.description ?? `Insert a ${suggestion.detail} ${suggestion.label}.`, '', '```yaml', preview(suggestion.snippet), '```'].join('\n'),
  );
  // Curated templates sort above generated skeletons; filterText keeps the group searchable, so
  // typing "flux" or "cilium" finds the right kind even when the label is just the kind name.
  item.sortText = `${suggestion.curated ? '0' : '1'}${suggestion.label}`;
  item.filterText = `${suggestion.label} ${suggestion.detail}`;

  return item;
}

/** Snippet syntax stripped down to something readable in a hover. */
function preview(snippet: string): string {
  return snippet
    .replace(/\$\{\d+\|([^|]*)\|\}/g, (_all, options: string) => options.split(',')[0] ?? '')
    .replace(/\$\{\d+:([^}]*)\}/g, '$1')
    .replace(/\$\{\d+\}/g, '')
    .replace(/\$\d+/g, '')
    .trimEnd();
}
