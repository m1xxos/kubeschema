import type { FileResolution, SchemaResolver } from '@kubeschema/core';
import * as vscode from 'vscode';

/** Only re-resolve when a line that can change the schema was touched. */
const SCHEMA_LINE = /^(apiVersion|kind):/m;
const DEBOUNCE_MS = 300;

export class StatusBar implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private readonly disposables: vscode.Disposable[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private enabled = true;

  constructor(private readonly resolver: SchemaResolver) {
    this.item = vscode.window.createStatusBarItem('kubeschema.status', vscode.StatusBarAlignment.Right, 99);
    this.item.command = 'kubeschema.showResolvedSchema';
    this.item.name = 'Kubeschema';

    this.disposables.push(
      this.item,
      vscode.window.onDidChangeActiveTextEditor(() => this.refresh()),
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.document !== vscode.window.activeTextEditor?.document) return;
        if (!event.contentChanges.some((change) => SCHEMA_LINE.test(change.text))) return;
        this.scheduleRefresh();
      }),
    );
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled;
    this.refresh();
  }

  refresh(): void {
    const editor = vscode.window.activeTextEditor;
    if (!this.enabled || editor?.document.languageId !== 'yaml') {
      this.item.hide();
      return;
    }

    const resolution = this.resolver.lastResolution(editor.document.uri.toString());
    if (!resolution) {
      this.item.hide();
      return;
    }

    this.item.text = `$(symbol-namespace) ${summarize(resolution)}`;
    this.item.tooltip = tooltipFor(resolution);
    this.item.show();
  }

  private scheduleRefresh(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.refresh(), DEBOUNCE_MS);
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    for (const disposable of this.disposables) disposable.dispose();
  }
}

function summarize(resolution: FileResolution): string {
  const resolved = resolution.docs.filter((doc) => doc.ref || doc.chart);
  if (resolved.length === 0) return 'no schema';
  // The chart is worth the width: it is the difference between "a HelmRelease" and "which chart's
  // values these are", and getting the wrong chart is the mistake this feature can actually make.
  if (resolved.length === 1) return describe(resolved[0]!);

  const unique = new Set(resolved.map(describe));
  return unique.size === 1 ? `${[...unique][0]!} ×${resolved.length}` : `${unique.size} kinds`;
}

function describe(doc: FileResolution['docs'][number]): string {
  if (!doc.ref) return doc.chart?.label ?? 'no schema';
  return doc.chart ? `${doc.ref.displayName} · ${doc.chart.label}` : doc.ref.displayName;
}

function tooltipFor(resolution: FileResolution): vscode.MarkdownString {
  const lines = resolution.docs.map((doc) => {
    const label = doc.ref ? `**${doc.ref.displayName}** — \`${doc.ref.source}\`` : `_${doc.reason ?? 'unresolved'}_`;
    const chart = doc.chart ? ` · Helm values: **${doc.chart.label}**` : '';
    return `- doc ${doc.doc.index}: ${label}${chart}`;
  });

  const markdown = new vscode.MarkdownString(['**Kubeschema**', '', ...lines].join('\n'));
  markdown.supportThemeIcons = true;
  return markdown;
}
