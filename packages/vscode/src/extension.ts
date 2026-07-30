import { SchemaIndex, SchemaResolver, SCHEME, TemplateProvider } from '@kubeschema/core';
import * as vscode from 'vscode';

import { bundledIndexData, bundledTemplates } from './bundled-index.js';
import { SuggestAutoTrigger } from './completion/auto-trigger.js';
import { TemplateCompletionProvider } from './completion/templates.js';
import { createIgnoreMatcher, readConfig, type KubeschemaConfig } from './config.js';
import { getTextSync } from './documents.js';
import {
  renderCompletionDiagnosis,
  renderCoverageReport,
  renderFileReport,
  ReportProvider,
  REPORT_SCHEME,
} from './report.js';
import { StatusBar } from './status.js';
import { acquireYamlApi, YAML_EXTENSION_ID } from './yaml-api.js';

const DISABLED_FILES_KEY = 'kubeschema.disabledFiles';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const output = vscode.window.createOutputChannel('Kubeschema', { log: true });
  context.subscriptions.push(output);

  const api = await acquireYamlApi();
  if (!api) {
    void vscode.window.showErrorMessage(
      `Kubeschema needs the ${YAML_EXTENSION_ID} extension, which appears to be disabled in this workspace.`,
    );
    return;
  }

  let config = readConfig();
  let ignoreMatcher = createIgnoreMatcher(config.ignore);
  const disabledFiles = new Set(context.workspaceState.get<string[]>(DISABLED_FILES_KEY, []));

  const resolver = new SchemaResolver({
    index: buildIndex(config),
    ignore: (uri) => !config.enable || disabledFiles.has(uri) || ignoreMatcher(uri),
    skipGoTemplates: config.skipGoTemplates,
  });

  const templates = new TemplateCompletionProvider(buildTemplateProvider(config), config.templatesEnabled);

  const autoTrigger = new SuggestAutoTrigger(config.autoSuggest);
  const statusBar = new StatusBar(resolver);
  const reports = new ReportProvider();
  context.subscriptions.push(statusBar, reports, autoTrigger);
  statusBar.setEnabled(config.statusBarEnabled);

  // The language server calls this on every validation, completion and hover, so it must stay
  // synchronous and allocation-light. Anything expensive belongs in the content callback.
  const requestSchema = (resourceUri: string): string | undefined => {
    const text = getTextSync(resourceUri);
    if (text === undefined) return undefined;

    const resolution = resolver.resolveFile(resourceUri, text);
    if (!resolution) return undefined;

    if (config.trace === 'verbose') {
      output.debug(`${resourceUri} -> ${resolution.contentUri}`);
    }
    return resolution.contentUri;
  };

  const requestSchemaContent = (schemaUri: string): string => resolver.contentFor(schemaUri);

  // A `label` argument would make a matching document short-circuit every other contributor,
  // so it is deliberately omitted.
  const registered = api.registerContributor(SCHEME, requestSchema, requestSchemaContent);
  if (!registered) {
    output.warn(`Another extension already registered the "${SCHEME}" schema scheme.`);
  }

  const rebuild = (): void => {
    config = readConfig();
    ignoreMatcher = createIgnoreMatcher(config.ignore);
    resolver.reconfigure({ index: buildIndex(config), skipGoTemplates: config.skipGoTemplates });
    templates.update(buildTemplateProvider(config), config.templatesEnabled);
    autoTrigger.setEnabled(config.autoSuggest);
    statusBar.setEnabled(config.statusBarEnabled);
  };

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(REPORT_SCHEME, reports),

    vscode.languages.registerCompletionItemProvider({ language: 'yaml' }, templates),

    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('kubeschema')) rebuild();
    }),

    vscode.workspace.onDidCloseTextDocument((document) => resolver.forget(document.uri.toString())),

    vscode.commands.registerCommand('kubeschema.showResolvedSchema', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      await reports.show('resolved-schema.md', renderFileReport(editor.document, resolver));
    }),

    vscode.commands.registerCommand('kubeschema.reportCoverage', async () => {
      await withProgress('Kubeschema: scanning workspace…', async () => {
        const uris = await vscode.workspace.findFiles('**/*.{yaml,yml}', '**/node_modules/**');
        const files = await Promise.all(
          uris.map(async (uri) => ({ uri, text: Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8') })),
        );
        await reports.show('coverage.md', renderCoverageReport(resolver, files));
      });
    }),

    vscode.commands.registerCommand('kubeschema.diagnoseCompletion', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      await reports.show('completion-diagnosis.md', await renderCompletionDiagnosis(editor, resolver));
    }),

    vscode.commands.registerCommand('kubeschema.insertResource', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      const suggestions = templates.suggestions();
      const picked = await vscode.window.showQuickPick(
        suggestions.map((suggestion) => ({
          label: suggestion.label,
          description: suggestion.detail,
          detail: suggestion.description,
          suggestion,
        })),
        { title: 'Insert Kubernetes resource', matchOnDescription: true, matchOnDetail: true },
      );
      if (!picked) return;

      await editor.insertSnippet(new vscode.SnippetString(picked.suggestion.snippet));
    }),

    vscode.commands.registerCommand('kubeschema.toggleForFile', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      const uri = editor.document.uri.toString();
      if (disabledFiles.delete(uri)) {
        void vscode.window.showInformationMessage('Kubeschema enabled for this file.');
      } else {
        disabledFiles.add(uri);
        void vscode.window.showInformationMessage('Kubeschema disabled for this file.');
      }

      await context.workspaceState.update(DISABLED_FILES_KEY, [...disabledFiles]);
      resolver.forget(uri);
      statusBar.refresh();
    }),
  );

  output.info(`Kubeschema ready: ${resolver.index.size} GVKs, kubernetes ${resolver.index.kubernetesVersion}`);
}

export function deactivate(): void {
  // Everything is registered through context.subscriptions.
}

function buildIndex(config: KubeschemaConfig): SchemaIndex {
  return SchemaIndex.load(bundledIndexData, {
    sources: config.sources,
    kubernetesVersion: config.kubernetesVersion,
    crdCatalogUrl: config.crdCatalogUrl,
    userSchemas: config.schemas,
  });
}

function buildTemplateProvider(config: KubeschemaConfig): TemplateProvider {
  return new TemplateProvider({
    index: buildIndex(config),
    curated: bundledTemplates,
    style: { indent: 2, sequenceIndent: config.templateSequenceIndent },
  });
}

async function withProgress(title: string, task: () => Promise<void>): Promise<void> {
  await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, task);
}
