import {
  ChartIndex,
  artifactHubUrl,
  chartsAtLine,
  chartKey,
  chartLabel,
  ChartLoader,
  ChartValuesProvider,
  SchemaCache,
  SchemaResolver,
  SCHEME,
  type SchemaIndexData,
} from '@kubeschema/core';
import {
  createMessageConnection,
  type MessageConnection,
  type MessageReader,
  type MessageWriter,
} from 'vscode-jsonrpc/node.js';

import { EventEmitter, once } from 'node:events';

import { crawlWorkspace, workspaceRoots } from './helm-workspace.js';
import { createIgnoreMatcher } from './ignore.js';
import { ResourceTemplates, type CompletionParams } from './templates.js';
import { DocumentMirror } from './mirror.js';
import { firstParam, forwardNotification, forwardRequest, type RawParams } from './rpc.js';
import { buildIndex, DEFAULT_SETTINGS, readSettings, type ProxySettings } from './settings.js';

/** Turns any LSP client into a content-aware schema provider. */
const OPEN_CHART = 'kubeschema.openChartOnArtifactHub';
const REGISTER_CUSTOM_SCHEMA = 'yaml/registerCustomSchemaRequest';
const CUSTOM_SCHEMA_REQUEST = 'custom/schema/request';
const CUSTOM_SCHEMA_CONTENT = 'custom/schema/content';
/** Makes the server ask us for http(s) schema bodies instead of fetching them itself. */
const REGISTER_CONTENT_REQUEST = 'yaml/registerContentRequest';
const CONTENT_REQUEST = 'vscode/content';

export interface ProxyOptions {
  indexData: SchemaIndexData;
  clientReader: MessageReader;
  clientWriter: MessageWriter;
  serverReader: MessageReader;
  serverWriter: MessageWriter;
  settings?: ProxySettings;
  /** Where fetched schemas are kept so they survive a restart and a lost network. */
  cacheDir: string;
  /** Where downloaded Helm charts are kept. Defaults to a `charts` directory beside the schemas. */
  chartCacheDir?: string;
  log?: (message: string) => void;
}

export interface Proxy {
  readonly resolver: SchemaResolver;
  dispose(): void;
}

/**
 * Sits between an editor and yaml-language-server and answers the server's schema questions.
 *
 * The server opts into this by handling `yaml/registerCustomSchemaRequest`: once notified, it asks
 * the *client* which schema a document should use, instead of matching file globs. That is the
 * same protocol redhat.vscode-yaml uses, so the resolution logic here is identical to the VSCode
 * extension's — no per-file `yaml.schemas` rewriting, no cache files on disk, and no race with
 * validation, since the server blocks on our reply inside its own resolve.
 *
 * Everything we do not handle is forwarded verbatim in both directions, including methods this
 * proxy has never heard of.
 */
export function createProxy(options: ProxyOptions): Proxy {
  const log = options.log ?? (() => {});

  let settings = options.settings ?? DEFAULT_SETTINGS;
  let ignoreMatcher = createIgnoreMatcher(settings.ignore);

  const cache = new SchemaCache(options.cacheDir, {
    // The CRD catalog is served from raw.githubusercontent, which rate-limits; the project also
    // publishes the same files on GitHub Pages.
    mirror: (url) => {
      const base = options.indexData.crd.base;
      return url.startsWith(base) ? options.indexData.crd.mirror + url.slice(base.length) : undefined;
    },
    onStale: (url, error) => log(`serving a cached copy of ${url}: ${error.message}`),
  });

  const mirror = new DocumentMirror();
  const diagnostics = new EventEmitter();
  const validated = new Set<string>();

  const chartIndex = new ChartIndex();
  const chartLoader = new ChartLoader({
    cacheDir: options.chartCacheDir ?? `${options.cacheDir}/charts`,
    useHelmCache: settings.helm.useHelmCache,
    onLog: (message) => log(`helm: ${message}`),
  });
  const charts = new ChartValuesProvider({
    index: chartIndex,
    loader: chartLoader,
    schema: { maxExpandedKeys: settings.helm.maxExpandedKeys },
    onLog: (message) => log(`helm: ${message}`),
  });

  let index = buildIndex(options.indexData, settings);
  let templates = new ResourceTemplates(index);
  let snippets = false;
  const resolver = new SchemaResolver({
    index,
    ignore: (uri) => !settings.enable || ignoreMatcher(uri),
    skipGoTemplates: settings.skipGoTemplates,
    charts: settings.helm.enable ? charts : undefined,
  });

  const applySettings = (source: unknown): void => {
    const next = readSettings(source, settings);
    settings = next;
    ignoreMatcher = createIgnoreMatcher(next.ignore);
    charts.reconfigure({ schema: { maxExpandedKeys: next.helm.maxExpandedKeys } });
    index = buildIndex(options.indexData, next);
    templates = new ResourceTemplates(index);
    resolver.reconfigure({
      index,
      skipGoTemplates: next.skipGoTemplates,
      charts: next.helm.enable ? charts : undefined,
    });
  };

  const client = createMessageConnection(options.clientReader, options.clientWriter);
  const server = createMessageConnection(options.serverReader, options.serverWriter);

  let registered = false;
  const registerOnce = (): void => {
    if (registered) return;
    registered = true;

    void server.sendNotification(REGISTER_CUSTOM_SCHEMA);

    // Taking over content fetching is what makes offline work: the server would otherwise pull
    // schemas over HTTP itself, with no persistent cache, and a lost network would strip
    // completions from every manifest.
    if (settings.cache) void server.sendNotification(REGISTER_CONTENT_REQUEST);

    log(`registered as schema provider${settings.cache ? ' and content provider' : ''}`);
  };

  // ---- editor -> server ----------------------------------------------------

  client.onRequest(async (method, params: RawParams, token) => {
    if (method === 'initialize') {
      const initParams = (Array.isArray(params) ? params[0] : params) as {
        initializationOptions?: unknown;
        capabilities?: { textDocument?: { completion?: { completionItem?: { snippetSupport?: boolean } } } };
      };
      snippets = initParams?.capabilities?.textDocument?.completion?.completionItem?.snippetSupport === true;
      if (initParams?.initializationOptions) applySettings(initParams.initializationOptions);

      // Not awaited: the editor is blocked on this reply, and a chart that has not been indexed
      // yet simply resolves to no values until the crawl catches up.
      if (settings.helm.enable) void indexCharts(initParams);
      const result = await forwardRequest(server, method, params, token) as {
        capabilities: { executeCommandProvider: { commands: string[] } };
      };
      result.capabilities.executeCommandProvider.commands.push(OPEN_CHART);
      return result;
    }
    if (method === 'textDocument/codeAction' && settings.enable && settings.helm.enable) {
      const request = firstParam(params) as {
        textDocument: { uri: string }; range: { start: { line: number } }; context: { only?: string[] };
      };
      const uri = request.textDocument.uri;
      const line = request.range.start.line;
      const text = mirror.getText(uri);
      const allowed = request.context.only;
      if (text !== undefined && (!allowed?.length || allowed.includes('source') || allowed.includes('source.kubeschema'))) {
        const locations = chartsAtLine(charts, uri, text, line);
        if (locations.length) {
          if (settings.trace) log(`offering Artifact Hub action for ${locations.map(chartLabel).join(', ')}`);
          const actions = await forwardRequest(server, method, params, token);
          return [...(Array.isArray(actions) ? actions : []), ...locations.map((location) => {
            const title = `Kubeschema: Open ${chartLabel(location)} on Artifact Hub`;
            return { title, kind: 'source.kubeschema', command: { title, command: OPEN_CHART, arguments: [uri, line, chartKey(location)] } };
          })];
        }
      }
    }
    if (method === 'workspace/executeCommand') {
      const request = firstParam(params) as { command: string; arguments?: [string, number, string] };
      if (request.command === OPEN_CHART) {
        if (!request.arguments) throw new Error('Missing Helm chart selection.');
        const [uri, line, key] = request.arguments;
        const text = mirror.getText(uri);
        const location = text && chartsAtLine(charts, uri, text, line)
          .find((candidate) => chartKey(candidate) === key);
        if (!location) throw new Error('The selected Helm chart is no longer bound to this document.');
        const result = await client.sendRequest<{ success: boolean }>('window/showDocument', {
          uri: await artifactHubUrl(location), external: true,
        });
        if (!result.success) throw new Error('The editor could not open Artifact Hub in a browser.');
        return null;
      }
    }
    if (method === 'textDocument/completion' && snippets && settings.enable) {
      const { textDocument: { uri }, position } = firstParam(params) as CompletionParams;
      const text = mirror.getText(uri);
      if (text !== undefined && !ignoreMatcher(uri) && !/\/values\.ya?ml$/i.test(uri) && !chartIndex.resolveValuesFile(uri)) {
        const items = templates.complete(text, position);
        if (items.length) {
          const result = await forwardRequest(server, method, params, token);
          if (Array.isArray(result)) return [...items, ...result];
          const list = result as { items: unknown[]; isIncomplete: boolean } | null;
          return { isIncomplete: false, ...list, items: [...items, ...(list?.items ?? [])] };
        }
      }
    }
    if (method === 'textDocument/completion') {
      const { textDocument: { uri } } = firstParam(params) as CompletionParams;
      const text = mirror.getText(uri);
      if (!validated.has(uri) && text !== undefined) {
        const result = await forwardRequest(server, method, params, token);
        const items = Array.isArray(result) ? result : (result as { items?: unknown[] } | null)?.items;
        if (items?.length || token.isCancellationRequested || !resolver.resolveFile(uri, text)) return result;
        // Validation of the latest edit may finish after an empty
        // first completion. Retry once as soon as that document is ready.
        if (!validated.has(uri)) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 1500);
          const cancellation = token.onCancellationRequested(() => controller.abort());
          try {
            await once(diagnostics, uri, { signal: controller.signal });
          } catch {
            return result;
          } finally {
            clearTimeout(timer);
            cancellation.dispose();
          }
        }
        if (token.isCancellationRequested || mirror.getText(uri) !== text) return result;
      }
    }
    return forwardRequest(server, method, params, token);
  });

  client.onNotification((method, params: RawParams) => {
    // The mirror must be updated before the message reaches the server: the server may ask us for
    // this document's schema while handling it, and it has to see the new text.
    switch (method) {
      case 'textDocument/didOpen':
        mirror.didOpen(firstParam(params) as never);
        indexOpenDocument(params);
        break;
      case 'textDocument/didChange':
        validated.delete((firstParam(params) as CompletionParams).textDocument.uri);
        mirror.didChange(firstParam(params) as never);
        indexOpenDocument(params);
        break;
      case 'textDocument/didClose': {
        const closeParams = firstParam(params) as { textDocument: { uri: string } };
        mirror.didClose(closeParams);
        validated.delete(closeParams.textDocument.uri);
        resolver.forget(closeParams.textDocument.uri);
        break;
      }
      case 'workspace/didChangeConfiguration': {
        const changeParams = firstParam(params) as { settings?: unknown };
        applySettings(changeParams?.settings);
        break;
      }
    }

    forwardNotification(server, method, params);

    // Registration has to happen after the server is initialized, and `initialized` is the first
    // moment that is guaranteed. Sending it twice is harmless, so later triggers can be added
    // safely if some client skips this notification.
    if (method === 'initialized') registerOnce();
  });

  // ---- server -> editor ----------------------------------------------------

  server.onRequest(async (method, params: RawParams, token) => {
    if (method === CUSTOM_SCHEMA_REQUEST) return handleSchemaRequest(params);
    if (method === CUSTOM_SCHEMA_CONTENT) return resolver.contentFor(String(firstParam(params)));
    if (method === CONTENT_REQUEST) return cache.get(String(firstParam(params)));
    const result = await forwardRequest(client, method, params, token);
    if (method === 'workspace/configuration' && Array.isArray(result)) {
      // yaml-language-server reads this VSCode-specific section even for other clients.
      // Its block string refactors require a non-empty indentation string.
      const request = firstParam(params) as { items?: Array<{ section?: string }> };
      return result.map((value, i) =>
        request?.items?.[i]?.section === '[yaml]' && value?.['editor.tabSize'] == null
          ? { ...value, 'editor.tabSize': 2 }
          : value,
      );
    }
    return result;
  });

  server.onNotification((method, params: RawParams) => {
    if (method === 'textDocument/publishDiagnostics') {
      const { uri } = firstParam(params) as { uri: string };
      if (mirror.getText(uri) !== undefined) {
        validated.add(uri);
        diagnostics.emit(uri);
      }
    }
    forwardNotification(client, method, params);
  });

  /** An unsaved edit counts: adding a HelmRepository should work before the file is written. */
  function indexOpenDocument(params: RawParams): void {
    if (!settings.helm.enable) return;

    const uri = (firstParam(params) as { textDocument?: { uri?: string } })?.textDocument?.uri;
    const text = uri ? mirror.getText(uri) : undefined;
    if (uri && text !== undefined) chartIndex.addFile(uri, text);
  }

  async function indexCharts(initParams: unknown): Promise<void> {
    try {
      const roots = await workspaceRoots(initParams);
      chartLoader.setWorkspaces(roots);

      const sources = await crawlWorkspace(chartIndex, roots.map((entry) => entry.root));
      log(`indexed ${sources} Helm chart sources under ${roots.length} root(s)`);
    } catch (error) {
      log(`could not index Helm chart sources: ${(error as Error).message}`);
    }
  }

  function handleSchemaRequest(params: RawParams): string | null {
    const uri = String(firstParam(params));
    const text = mirror.getText(uri);
    if (text === undefined) return null;

    const resolution = resolver.resolveFile(uri, text);
    if (!resolution) return null;

    // The content request that follows joins a download already in flight.
    for (const doc of resolution.docs) if (doc.chart) charts.prefetch(doc.chart);

    if (settings.trace) log(`${uri} -> ${resolution.contentUri}`);
    return resolution.contentUri;
  }

  client.listen();
  server.listen();

  return {
    resolver,
    dispose(): void {
      client.dispose();
      server.dispose();
    },
  };
}

export { SCHEME };
