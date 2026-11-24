import {
  artifactHubUrl,
  chartsAtLine,
  chartLabel,
  ChartLoader,
  ChartValuesProvider,
  SchemaIndex,
  SchemaResolver,
  SCHEME,
  TemplateProvider,
  type SchemaIndexData,
} from '@kubeschema/core';
import * as vscode from 'vscode';

import { bundledIndexData, bundledTemplates } from './bundled-index.js';
import { SuggestAutoTrigger } from './completion/auto-trigger.js';
import { GvkCompletionProvider } from './completion/gvk.js';
import { TemplateCompletionProvider } from './completion/templates.js';
import { createIgnoreMatcher, readConfig, type KubeschemaConfig } from './config.js';
import { getTextSync } from './documents.js';
import { ChartWorkspace, valuesOverrides, workspaceRemotes } from './helm/workspace.js';
import { countGvks, loadIndex, refreshIndex, resetIndex } from './index-refresh.js';
import {
  renderChartValuesReport,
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

  // A previously downloaded index wins over the bundled one, which ages from the day it ships.
  let indexSource = await loadIndex(context, bundledIndexData);

  // Helm values completion needs three things wired together: an index of where charts live
  // (built by crawling the workspace), a loader that can fetch them, and the provider that turns
  // the two into a schema. Everything expensive happens off the schema-request path.
  const chartWorkspace = new ChartWorkspace(() => statusBar.refresh());
  const chartLoader = new ChartLoader({
    cacheDir: vscode.Uri.joinPath(context.globalStorageUri, 'charts').fsPath,
    useHelmCache: config.helm.useHelmCache,
    workspaces: await workspaceRemotes(),
    onLog: (message) => output.debug(`helm: ${message}`),
  });
  const charts = new ChartValuesProvider({
    index: chartWorkspace.index,
    loader: chartLoader,
    overrides: valuesOverrides(config.helm),
    schema: { maxExpandedKeys: config.helm.maxExpandedKeys },
    onLog: (message) => output.debug(`helm: ${message}`),
  });

  const resolver = new SchemaResolver({
    index: buildIndex(config, indexSource.data),
    ignore: (uri) => !config.enable || disabledFiles.has(uri) || ignoreMatcher(uri),
    skipGoTemplates: config.skipGoTemplates,
    charts: config.helm.enable ? charts : undefined,
  });

  const templates = new TemplateCompletionProvider(
    buildTemplateProvider(config, indexSource.data),
    config.templatesEnabled,
    (document) =>
      config.helm.enable && charts.bindings(document.uri.toString(), document.getText()).length > 0,
  );
  const gvk = new GvkCompletionProvider(buildIndex(config, indexSource.data));

  const autoTrigger = new SuggestAutoTrigger(config.autoSuggest);
  const statusBar = new StatusBar(resolver);
  const reports = new ReportProvider();
  context.subscriptions.push(statusBar, reports, autoTrigger, chartWorkspace);
  statusBar.setEnabled(config.statusBarEnabled);

  // The language server calls this on every validation, completion and hover, so it must stay
  // synchronous and allocation-light. Anything expensive belongs in the content callback.
  const requestSchema = (resourceUri: string): string | undefined => {
    const text = getTextSync(resourceUri);
    if (text === undefined) return undefined;

    const resolution = resolver.resolveFile(resourceUri, text);
    if (!resolution) return undefined;

    // Start the chart download here rather than when the schema body is asked for. This callback
    // always runs first, so the content request that follows joins a fetch already in progress.
    for (const doc of resolution.docs) {
      if (doc.chart) charts.prefetch(doc.chart);
    }

    if (config.trace === 'verbose') {
      output.debug(`${resourceUri} -> ${resolution.contentUri}`);
    }
    return resolution.contentUri;
  };

  // `requestSchemaContent` is awaited by the language client, which is what makes fetching a chart
  // here legal — `requestSchema` above must stay synchronous.
  const requestSchemaContent = (schemaUri: string): string | Promise<string> =>
    resolver.contentFor(schemaUri);

  // A `label` argument would make a matching document short-circuit every other contributor,
  // so it is deliberately omitted.
  const registered = api.registerContributor(SCHEME, requestSchema, requestSchemaContent);
  if (!registered) {
    output.warn(`Another extension already registered the "${SCHEME}" schema scheme.`);
  }

  const rebuild = (): void => {
    config = readConfig();
    ignoreMatcher = createIgnoreMatcher(config.ignore);
    charts.reconfigure({
      overrides: valuesOverrides(config.helm),
      schema: { maxExpandedKeys: config.helm.maxExpandedKeys },
    });
    resolver.reconfigure({
      index: buildIndex(config, indexSource.data),
      skipGoTemplates: config.skipGoTemplates,
      charts: config.helm.enable ? charts : undefined,
    });
    templates.update(buildTemplateProvider(config, indexSource.data), config.templatesEnabled);
    gvk.update(buildIndex(config, indexSource.data));
    autoTrigger.setEnabled(config.autoSuggest);
    statusBar.setEnabled(config.statusBarEnabled);
  };

  context.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(REPORT_SCHEME, reports),

    vscode.languages.registerCompletionItemProvider({ language: 'yaml' }, templates),
    vscode.languages.registerCompletionItemProvider({ language: 'yaml' }, gvk),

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

    vscode.commands.registerCommand('kubeschema.refreshIndex', async () => {
      // CRDs appear far more often than extension releases, so the index is fetched separately
      // from the version that shipped it.
      await withProgress('Kubeschema: refreshing the schema index…', async () => {
        try {
          const before = resolver.index.size;
          const data = await refreshIndex(context, bundledIndexData);
          indexSource = { data, origin: 'downloaded', generatedAt: data.generatedAt };
          rebuild();

          const after = resolver.index.size;
          const change = after === before ? 'unchanged' : `${before} → ${after}`;
          void vscode.window.showInformationMessage(
            `Kubeschema index refreshed: ${countGvks(data)} GVKs (${change}), generated ${data.generatedAt.slice(0, 10)}.`,
          );
        } catch (error) {
          // The previous index is still in place — that is the point of not overwriting on failure.
          void vscode.window.showErrorMessage(`Kubeschema could not refresh the index: ${(error as Error).message}`);
        }
      });
    }),

    vscode.commands.registerCommand('kubeschema.refreshChart', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      const bound = charts.bindings(editor.document.uri.toString(), editor.document.getText());
      if (bound.length === 0) {
        void vscode.window.showInformationMessage('Kubeschema: no Helm chart is bound to this file.');
        return;
      }

      for (const binding of bound) charts.forget(binding.location);
      void vscode.window.showInformationMessage(
        `Kubeschema will refetch ${bound.map((binding) => binding.label).join(', ')} on the next edit.`,
      );
    }),

    vscode.commands.registerCommand('kubeschema.openChartOnArtifactHub', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;
      const locations = chartsAtLine(charts, editor.document.uri.toString(), editor.document.getText(), editor.selection.active.line);
      if (!locations.length) {
        void vscode.window.showInformationMessage('Kubeschema: no Helm chart is bound to this YAML document.');
        return;
      }
      const location = locations.length === 1 ? locations[0] : (await vscode.window.showQuickPick(
        locations.map((location) => ({ label: chartLabel(location), location })),
        { placeHolder: 'Choose a Helm chart to open on Artifact Hub' },
      ))?.location;
      if (location) await vscode.env.openExternal(vscode.Uri.parse(await artifactHubUrl(location)));
    }),

    vscode.commands.registerCommand('kubeschema.openChartValuesFile', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      const bound = charts.bindings(editor.document.uri.toString(), editor.document.getText());
      const binding = bound[0];
      if (!binding) {
        void vscode.window.showInformationMessage('Kubeschema: no Helm chart is bound to this file.');
        return;
      }

      // The published file, opened beside the edit. Completion says what a key is; the chart's own
      // values file is still the only place to see what it sits next to and what shape it expects.
      const artifacts = await withProgress(`Kubeschema: fetching ${binding.label}…`, async () =>
        charts.artifacts(binding.location),
      );

      if (!artifacts?.valuesYaml) {
        void vscode.window.showWarningMessage(
          `Kubeschema could not read values.yaml for ${binding.label}. See the Kubeschema output channel.`,
        );
        return;
      }

      await reports.show(
        `${binding.label.replace(/\s+/g, '-')}-values.yaml`,
        `# ${binding.label} — values.yaml as published\n${artifacts.valuesYaml}`,
        'yaml',
      );
    }),

    vscode.commands.registerCommand('kubeschema.showChartValues', async () => {
      const editor = vscode.window.activeTextEditor;
      if (!editor) return;

      await reports.show(
        'chart-values.md',
        await renderChartValuesReport(editor.document, charts, chartWorkspace),
      );
    }),

    vscode.commands.registerCommand('kubeschema.resetIndex', async () => {
      await resetIndex(context);
      indexSource = { data: bundledIndexData, origin: 'bundled', generatedAt: bundledIndexData.generatedAt };
      rebuild();
      void vscode.window.showInformationMessage('Kubeschema is back on the index it shipped with.');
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

  output.info(
    `Kubeschema ready: ${resolver.index.size} GVKs, kubernetes ${resolver.index.kubernetesVersion}, ` +
      `${indexSource.origin} index generated ${indexSource.generatedAt}`,
  );

  // Deliberately not awaited: a `sourceRef` cannot be resolved until this finishes, but blocking
  // activation on a whole-workspace crawl would delay every other feature for a chart nobody may
  // open. Documents resolved before it lands simply get no chart, and re-resolve once it does.
  if (config.helm.enable) {
    void chartWorkspace
      .crawl()
      .then((sources) => output.info(`Kubeschema indexed ${sources} Helm chart sources`))
      .catch((error: Error) => output.warn(`Kubeschema could not index chart sources: ${error.message}`));
  }
}

export function deactivate(): void {
  // Everything is registered through context.subscriptions.
}

function buildIndex(config: KubeschemaConfig, data: SchemaIndexData = bundledIndexData): SchemaIndex {
  return SchemaIndex.load(data, {
    sources: config.sources,
    kubernetesVersion: config.kubernetesVersion,
    crdCatalogUrl: config.crdCatalogUrl,
    userSchemas: config.schemas,
  });
}

function buildTemplateProvider(config: KubeschemaConfig, data?: SchemaIndexData): TemplateProvider {
  return new TemplateProvider({
    index: buildIndex(config, data),
    curated: bundledTemplates,
    style: { indent: 2, sequenceIndent: config.templateSequenceIndent },
  });
}

async function withProgress<T>(title: string, task: () => Promise<T>): Promise<T> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title }, task);
}
