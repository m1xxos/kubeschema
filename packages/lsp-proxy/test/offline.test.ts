import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from 'vscode-jsonrpc/node.js';
import { afterEach, beforeAll, afterAll, describe, expect, it } from 'vitest';

const BIN = fileURLToPath(new URL('../bin/kubeschema-lsp.mjs', import.meta.url));

/** A stand-in for the CRD catalog, so the test can take the network away on purpose. */
const CRD_SCHEMA = JSON.stringify({
  description: 'HelmRelease is the Schema for the helmreleases API',
  type: 'object',
  properties: {
    apiVersion: { type: 'string' },
    kind: { type: 'string' },
    metadata: { type: 'object' },
    spec: {
      type: 'object',
      additionalProperties: false,
      required: ['interval'],
      properties: { interval: { type: 'string' }, chart: { type: 'object' } },
    },
  },
});

const MANIFEST = [
  'apiVersion: helm.toolkit.fluxcd.io/v2',
  'kind: HelmRelease',
  'metadata:',
  '  name: cert-manager',
  'spec:',
  '  interval: 20m0s',
  '  intervall: 5m',
].join('\n');

interface Diagnostic {
  message: string;
}

class Client {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly connection: MessageConnection;
  private readonly published = new Map<string, Diagnostic[]>();

  constructor(cacheDir: string) {
    this.child = spawn(process.execPath, [BIN, '--stdio', '--cache-dir', cacheDir], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.connection = createMessageConnection(
      new StreamMessageReader(this.child.stdout),
      new StreamMessageWriter(this.child.stdin),
    );
    this.connection.onNotification('textDocument/publishDiagnostics', (p: { uri: string; diagnostics: Diagnostic[] }) => {
      this.published.set(p.uri, p.diagnostics);
    });
    this.connection.listen();
  }

  async start(catalogUrl: string): Promise<void> {
    await this.connection.sendRequest('initialize', {
      processId: process.pid,
      rootUri: 'file:///tmp/kubeschema-offline',
      capabilities: { textDocument: { publishDiagnostics: {} } },
      initializationOptions: {
        yaml: { validate: true, schemaStore: { enable: false } },
        kubeschema: { crdCatalogUrl: catalogUrl },
      },
    });
    void this.connection.sendNotification('initialized', {});
  }

  didOpen(uri: string, text: string): void {
    void this.connection.sendNotification('textDocument/didOpen', {
      textDocument: { uri, languageId: 'yaml', version: 1, text },
    });
  }

  waitFor(uri: string, predicate: (d: Diagnostic[]) => boolean, timeoutMs = 20_000): Promise<Diagnostic[]> {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const poll = setInterval(() => {
        const diagnostics = this.published.get(uri);
        if (diagnostics && predicate(diagnostics)) {
          clearInterval(poll);
          resolve(diagnostics);
        } else if (Date.now() - started > timeoutMs) {
          clearInterval(poll);
          reject(new Error(`timed out; last seen ${JSON.stringify(diagnostics?.map((d) => d.message) ?? [])}`));
        }
      }, 200);
    });
  }

  dispose(): void {
    this.connection.dispose();
    this.child.kill();
  }
}

describe('schemas keep working without the network', () => {
  let server: Server | undefined;
  let catalogUrl: string;
  let cacheDir: string;
  let requests = 0;
  const clients: Client[] = [];

  beforeAll(async () => {
    cacheDir = await mkdtemp(join(tmpdir(), 'kubeschema-offline-'));

    server = createServer((_req, res) => {
      requests++;
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: 'W/"fixed"' });
      res.end(CRD_SCHEMA);
    });

    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const address = server!.address();
    catalogUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });

  afterEach(() => {
    for (const client of clients.splice(0)) client.dispose();
  });

  afterAll(async () => {
    server?.close();
    await rm(cacheDir, { recursive: true, force: true });
  });

  it('fetches the schema and validates against it', async () => {
    const client = new Client(cacheDir);
    clients.push(client);
    await client.start(catalogUrl);

    const uri = 'file:///tmp/kubeschema-offline/first.yaml';
    client.didOpen(uri, MANIFEST);

    const diagnostics = await client.waitFor(uri, (all) => all.some((d) => d.message.includes('intervall')));
    expect(diagnostics.some((d) => d.message.includes('intervall'))).toBe(true);
    expect(requests).toBeGreaterThan(0);
  });

  it('still validates after a restart with the catalog unreachable', async () => {
    // The plane test. Everything the language server needs has already been written to disk, and
    // taking the host away entirely must not cost the manifest its schema.
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;

    const client = new Client(cacheDir);
    clients.push(client);
    await client.start(catalogUrl);

    const uri = 'file:///tmp/kubeschema-offline/second.yaml';
    client.didOpen(uri, MANIFEST);

    const diagnostics = await client.waitFor(uri, (all) => all.some((d) => d.message.includes('intervall')));
    expect(diagnostics.some((d) => d.message.includes('intervall'))).toBe(true);
  });
});
