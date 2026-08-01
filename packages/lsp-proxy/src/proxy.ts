import { SchemaCache, SchemaResolver, SCHEME, type SchemaIndexData } from '@kubeschema/core';
import {
  createMessageConnection,
  type MessageConnection,
  type MessageReader,
  type MessageWriter,
} from 'vscode-jsonrpc/node.js';

import { createIgnoreMatcher } from './ignore.js';
import { DocumentMirror } from './mirror.js';
import { firstParam, forwardNotification, forwardRequest, type RawParams } from './rpc.js';
import { buildIndex, DEFAULT_SETTINGS, readSettings, type ProxySettings } from './settings.js';

/** Turns any LSP client into a content-aware schema provider. */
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
  const resolver = new SchemaResolver({
    index: buildIndex(options.indexData, settings),
    ignore: (uri) => !settings.enable || ignoreMatcher(uri),
    skipGoTemplates: settings.skipGoTemplates,
  });

  const applySettings = (source: unknown): void => {
    const next = readSettings(source, settings);
    settings = next;
    ignoreMatcher = createIgnoreMatcher(next.ignore);
    resolver.reconfigure({ index: buildIndex(options.indexData, next), skipGoTemplates: next.skipGoTemplates });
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

  client.onRequest((method, params: RawParams, token) => {
    if (method === 'initialize') {
      const initParams = (Array.isArray(params) ? params[0] : params) as { initializationOptions?: unknown };
      if (initParams?.initializationOptions) applySettings(initParams.initializationOptions);
    }
    return forwardRequest(server, method, params, token);
  });

  client.onNotification((method, params: RawParams) => {
    // The mirror must be updated before the message reaches the server: the server may ask us for
    // this document's schema while handling it, and it has to see the new text.
    switch (method) {
      case 'textDocument/didOpen':
        mirror.didOpen(firstParam(params) as never);
        break;
      case 'textDocument/didChange':
        mirror.didChange(firstParam(params) as never);
        break;
      case 'textDocument/didClose': {
        const closeParams = firstParam(params) as { textDocument: { uri: string } };
        mirror.didClose(closeParams);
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

  server.onRequest((method, params: RawParams, token) => {
    if (method === CUSTOM_SCHEMA_REQUEST) return handleSchemaRequest(params);
    if (method === CUSTOM_SCHEMA_CONTENT) return resolver.contentFor(String(firstParam(params)));
    if (method === CONTENT_REQUEST) return cache.get(String(firstParam(params)));
    return forwardRequest(client, method, params, token);
  });

  server.onNotification((method, params: RawParams) => {
    forwardNotification(client, method, params);
  });

  function handleSchemaRequest(params: RawParams): string | null {
    const uri = String(firstParam(params));
    const text = mirror.getText(uri);
    if (text === undefined) return null;

    const resolution = resolver.resolveFile(uri, text);
    if (!resolution) return null;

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
