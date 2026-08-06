import {
  gvkKey,
  refUrl,
  scanDocumentsAccurate,
  type ChartValuesProvider,
  type SchemaResolver,
} from '@kubeschema/core';
import * as vscode from 'vscode';

export const REPORT_SCHEME = 'kubeschema-report';

/**
 * Backs the "Show Resolved Schema" and "Report Coverage" commands.
 *
 * This is the extension's primary debugging surface: when a file is not getting the completion the
 * user expects, the answer is always "which schema did we pick, and why" — and that has to be
 * visible without a debugger attached.
 */
export class ReportProvider implements vscode.TextDocumentContentProvider {
  private readonly contents = new Map<string, string>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();

  readonly onDidChange = this.emitter.event;

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? 'No report.';
  }

  async show(name: string, body: string, language = 'markdown'): Promise<void> {
    const uri = vscode.Uri.parse(`${REPORT_SCHEME}:${name}`);
    this.contents.set(uri.toString(), body);
    this.emitter.fire(uri);

    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: true, viewColumn: vscode.ViewColumn.Beside });
    await vscode.languages.setTextDocumentLanguage(document, language);
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

export function renderFileReport(document: vscode.TextDocument, resolver: SchemaResolver): string {
  const uri = document.uri.toString();
  const resolution = resolver.resolveFile(uri, document.getText());

  const lines = [`# Kubeschema — ${vscode.workspace.asRelativePath(document.uri)}`, ''];

  if (!resolution) {
    lines.push(
      'No schema applied: nothing in this file looks like a Kubernetes resource, or the file is ignored.',
      '',
      'Kubeschema stays out of the way here, so `yaml.schemas` and the SchemaStore still apply.',
    );
    return lines.join('\n');
  }

  lines.push(`Schema URI: \`${resolution.contentUri}\``, '');

  for (const doc of resolution.docs) {
    lines.push(`## Document ${doc.doc.index}  (lines ${doc.doc.startLine + 1}–${doc.doc.endLine + 1})`, '');

    if (doc.ref) {
      lines.push(
        `- kind: **${gvkKey(doc.ref.gvk)}**`,
        `- source: \`${doc.ref.source}\``,
        `- schema: ${refUrl(doc.ref)}`,
        '',
      );
    } else {
      lines.push(
        `- apiVersion: \`${doc.doc.apiVersion ?? '—'}\``,
        `- kind: \`${doc.doc.kind ?? '—'}\``,
        `- **no schema**: ${explain(doc.reason)}`,
        '',
      );
    }
  }

  lines.push('## Payload', '', '```json', prettyJson(resolution.payload), '```');
  return lines.join('\n');
}

/**
 * Answers "why did nothing pop up while I typed".
 *
 * Completion in YAML has several independent gates — the effective `quickSuggestions` for the
 * language, whether any provider registers a trigger character (yaml-language-server registers
 * none), and whether a schema resolved at all — and guessing which one is shut is hopeless from
 * the outside. This prints all of them for the cursor's actual position.
 */
export async function renderCompletionDiagnosis(
  editor: vscode.TextEditor,
  resolver: SchemaResolver,
): Promise<string> {
  const { document, selection } = editor;
  const position = selection.active;
  const config = vscode.workspace.getConfiguration('editor', { languageId: 'yaml', uri: document.uri });
  const quickSuggestions = config.get<Record<string, unknown> | boolean>('quickSuggestions');

  const resolution = resolver.resolveFile(document.uri.toString(), document.getText());

  const completions = await vscode.commands.executeCommand<vscode.CompletionList>(
    'vscode.executeCompletionItemProvider',
    document.uri,
    position,
  );
  const items = completions?.items ?? [];

  const lines = [
    '# Kubeschema — completion diagnosis',
    '',
    `File: \`${vscode.workspace.asRelativePath(document.uri)}\``,
    `Language mode: \`${document.languageId}\``,
    `Cursor: line ${position.line + 1}, column ${position.character + 1}`,
    `Line text: \`${JSON.stringify(document.lineAt(position.line).text)}\``,
    '',
    '## Editor settings for YAML',
    '',
    `- \`editor.quickSuggestions\`: \`${JSON.stringify(quickSuggestions)}\``,
    `- \`editor.suggestOnTriggerCharacters\`: \`${config.get('suggestOnTriggerCharacters')}\``,
    `- \`editor.quickSuggestionsDelay\`: \`${config.get('quickSuggestionsDelay')}\``,
    '',
    'If `strings` is off, typing an indented word will not open the widget on its own —',
    'YAML tokenizes it as a string until the `:` arrives. Kubeschema opens it anyway from its own',
    'debounced trigger, which is what `kubeschema.autoSuggest` turns off.',
    '',
    '## Schema',
    '',
  ];

  if (!resolution) {
    lines.push('No schema resolved for this file — see `Kubeschema: Show Resolved Schema`.');
  } else {
    for (const doc of resolution.docs) {
      lines.push(`- doc ${doc.doc.index}: ${doc.ref ? doc.ref.displayName : `unresolved (${doc.reason})`}`);
    }
  }

  lines.push(
    '',
    '## Completion at the cursor',
    '',
    `Providers returned **${items.length}** items.`,
    '',
    ...items.slice(0, 25).map((item) => `- \`${labelOf(item)}\`${item.detail ? ` — ${item.detail}` : ''}`),
  );
  if (items.length > 25) lines.push(`- … and ${items.length - 25} more`);

  if (items.length === 0) {
    lines.push(
      '',
      'Nothing came back at all, which means the position itself is the problem rather than the',
      'trigger — a value position, inside a comment, or a document with no schema.',
    );
  }

  return lines.join('\n');
}

function labelOf(item: vscode.CompletionItem): string {
  return typeof item.label === 'string' ? item.label : item.label.label;
}

/**
 * Answers "which chart's values am I actually editing, and what does it know".
 *
 * Binding a file to a chart runs through several files — a `sourceRef`, the repository that
 * declares the URL, sometimes a kustomize generator — and when it comes out wrong the useful
 * question is which of those hops failed.
 */
export async function renderChartValuesReport(
  document: vscode.TextDocument,
  charts: ChartValuesProvider,
  workspace: { index: { size: number }; ready: boolean },
): Promise<string> {
  const bindings = charts.bindings(document.uri.toString(), document.getText());

  const lines = [
    `# Kubeschema — Helm values for ${vscode.workspace.asRelativePath(document.uri)}`,
    '',
    `Chart sources indexed: **${workspace.index.size}**${workspace.ready ? '' : ' (workspace crawl still running)'}`,
    '',
  ];

  if (bindings.length === 0) {
    lines.push(
      'No chart is bound to this file.',
      '',
      'A HelmRelease binds through its `sourceRef`, which needs the HelmRepository or OCIRepository',
      'it names to be somewhere in the workspace. A bare values file binds through whatever',
      'references it — a kustomize `configMapGenerator` plus a `valuesFrom` entry. Failing both, say',
      'so outright with a comment:',
      '',
      '```yaml',
      '# kubeschema: chart=cilium version=1.18.6 repo=https://helm.cilium.io/',
      '```',
    );
    return lines.join('\n');
  }

  for (const binding of bindings) {
    const schema = JSON.parse(await charts.content(binding.contentUri)) as Record<string, unknown>;
    const values = valuesNode(schema, binding.valuesPath);
    const properties = Object.entries((values?.properties ?? {}) as Record<string, { description?: string }>);
    const documented = properties.filter(([, value]) => value.description).length;

    lines.push(
      `## ${binding.label}`,
      '',
      `- location: \`${JSON.stringify(binding.location)}\``,
      `- values path: \`${binding.valuesPath.join('.') || '(whole document)'}\``,
      `- top-level keys: **${properties.length}**, of which **${documented}** carry documentation`,
      '',
    );

    if (properties.length === 0) {
      lines.push(
        'The chart was not reachable, or it ships neither a `values.schema.json` nor a `values.yaml`.',
        'See the Kubeschema output channel for what was tried.',
        '',
      );
    } else {
      lines.push(
        ...properties.slice(0, 30).map(([key, value]) => `- \`${key}\`${value.description ? ` — ${firstSentence(value.description)}` : ''}`),
      );
      if (properties.length > 30) lines.push(`- … and ${properties.length - 30} more`);
      lines.push('');
    }
  }

  return lines.join('\n');
}

/** Walk back down the wrapper {@link wrapAtPath} built, to the values schema itself. */
function valuesNode(
  schema: Record<string, unknown>,
  path: (string | number)[],
): { properties?: unknown } | undefined {
  let node: Record<string, unknown> | undefined = schema;

  for (const segment of path) {
    if (!node) return undefined;
    node =
      typeof segment === 'number'
        ? ((node.items as Record<string, unknown>[] | undefined)?.[segment] as Record<string, unknown>)
        : ((node.properties as Record<string, Record<string, unknown>> | undefined)?.[segment]);
  }

  return node;
}

function firstSentence(text: string): string {
  const trimmed = text.trim();
  const stop = trimmed.search(/[.!?](\s|$)/);
  return stop === -1 ? trimmed.slice(0, 120) : trimmed.slice(0, stop + 1);
}

export function renderCoverageReport(
  resolver: SchemaResolver,
  files: Array<{ uri: vscode.Uri; text: string }>,
): string {
  const unresolved = new Map<string, number>();
  const bySource = new Map<string, number>();
  let documents = 0;
  let resolved = 0;
  let skipped = 0;

  for (const file of files) {
    const { docs } = scanDocumentsAccurate(file.text);
    const resolution = resolver.resolveFile(file.uri.toString(), file.text);

    if (!resolution) {
      if (docs.some((doc) => doc.gvk)) skipped++;
      continue;
    }

    for (const doc of resolution.docs) {
      if (doc.reason === 'empty' || doc.reason === 'no-gvk') continue;
      documents++;

      if (doc.ref) {
        resolved++;
        bySource.set(doc.ref.source, (bySource.get(doc.ref.source) ?? 0) + 1);
      } else if (doc.doc.gvk) {
        const key = gvkKey(doc.doc.gvk);
        unresolved.set(key, (unresolved.get(key) ?? 0) + 1);
      }
    }
  }

  const percent = documents === 0 ? 100 : (resolved / documents) * 100;
  const lines = [
    '# Kubeschema — workspace coverage',
    '',
    `- YAML files scanned: **${files.length}** (${skipped} ignored or fully templated)`,
    `- Kubernetes documents: **${documents}**`,
    `- Resolved: **${resolved}** (${percent.toFixed(1)}%)`,
    '',
    '## By source',
    '',
    ...[...bySource].sort((a, b) => b[1] - a[1]).map(([source, count]) => `- \`${source}\`: ${count}`),
  ];

  if (unresolved.size > 0) {
    lines.push(
      '',
      `## Unresolved (${unresolved.size} distinct)`,
      '',
      ...[...unresolved].sort((a, b) => b[1] - a[1]).map(([key, count]) => `- \`${key}\` × ${count}`),
      '',
      'Add these under `kubeschema.schemas` to point them at a schema of your own.',
    );
  }

  return lines.join('\n');
}

function explain(reason: string | undefined): string {
  switch (reason) {
    case 'go-template':
      return 'the document contains `{{`, so it is a Go/Helm template rather than YAML';
    case 'unknown-gvk':
      return 'this group/version/kind is in neither catalog';
    case 'no-gvk':
      return 'no top-level `apiVersion` and `kind`';
    case 'empty':
      return 'the document is empty';
    default:
      return 'unknown';
  }
}

function prettyJson(json: string): string {
  try {
    return JSON.stringify(JSON.parse(json), null, 2);
  } catch {
    return json;
  }
}
