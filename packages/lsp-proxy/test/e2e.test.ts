import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from 'vscode-jsonrpc/node.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BIN = fileURLToPath(new URL('../bin/kubeschema-lsp.mjs', import.meta.url));

interface Diagnostic {
  range: { start: { line: number; character: number } };
  message: string;
}

interface PublishDiagnostics {
  uri: string;
  diagnostics: Diagnostic[];
}

interface CompletionItem {
  label: string;
}

/**
 * Drives the proxy exactly as an editor would: spawn the binary, speak LSP over its stdio, and
 * assert on what comes back. Nothing is stubbed — this runs the real yaml-language-server and
 * fetches real schemas, because the whole design rests on how that server behaves.
 */
class TestClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly connection: MessageConnection;
  private readonly published = new Map<string, PublishDiagnostics>();
  private readonly waiters: Array<{ predicate: (p: PublishDiagnostics) => boolean; resolve: () => void }> = [];

  constructor() {
    this.child = spawn(process.execPath, [BIN, '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.connection = createMessageConnection(
      new StreamMessageReader(this.child.stdout),
      new StreamMessageWriter(this.child.stdin),
    );

    this.connection.onNotification('textDocument/publishDiagnostics', (params: PublishDiagnostics) => {
      this.published.set(params.uri, params);
      for (const waiter of [...this.waiters]) {
        if (!waiter.predicate(params)) continue;
        this.waiters.splice(this.waiters.indexOf(waiter), 1);
        waiter.resolve();
      }
    });

    this.connection.listen();
  }

  async initialize(rootUri: string): Promise<void> {
    await this.connection.sendRequest('initialize', {
      processId: process.pid,
      rootUri,
      capabilities: { textDocument: { publishDiagnostics: {}, completion: { completionItem: {} } } },
      initializationOptions: { kubeschema: { trace: false } },
    });
    void this.connection.sendNotification('initialized', {});
    // Without this the server never answers yaml/get/jsonSchema, which is what the status bar uses.
    void this.connection.sendNotification('yaml/supportSchemaSelection');
    void this.connection.sendNotification('workspace/didChangeConfiguration', {
      settings: { yaml: { validate: true, completion: true, schemaStore: { enable: false } } },
    });
  }

  didOpen(uri: string, text: string): void {
    void this.connection.sendNotification('textDocument/didOpen', {
      textDocument: { uri, languageId: 'yaml', version: 1, text },
    });
  }

  didChange(uri: string, version: number, text: string): void {
    void this.connection.sendNotification('textDocument/didChange', {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    });
  }

  /** Incremental edit, which is what real editors send and what the mirror must handle. */
  didChangeIncremental(
    uri: string,
    version: number,
    range: { start: { line: number; character: number }; end: { line: number; character: number } },
    text: string,
  ): void {
    void this.connection.sendNotification('textDocument/didChange', {
      textDocument: { uri, version },
      contentChanges: [{ range, text }],
    });
  }

  /** What redhat.vscode-yaml's status bar renders, which is `schema.name ?? schema.uri`. */
  async statusBarSchemas(uri: string): Promise<Array<{ name?: string; uri: string }>> {
    return (await this.connection.sendRequest('yaml/get/jsonSchema', uri)) ?? [];
  }

  async codeLensTitles(uri: string): Promise<string[]> {
    const lenses = await this.connection.sendRequest<Array<{ command?: { title: string } }>>(
      'textDocument/codeLens',
      { textDocument: { uri } },
    );
    return (lenses ?? []).map((lens) => lens.command?.title ?? '');
  }

  async completion(uri: string, line: number, character: number): Promise<string[]> {
    const result = await this.connection.sendRequest<{ items?: CompletionItem[] } | CompletionItem[]>(
      'textDocument/completion',
      { textDocument: { uri }, position: { line, character } },
    );
    const items = Array.isArray(result) ? result : (result?.items ?? []);
    return items.map((item) => item.label);
  }

  waitForDiagnostics(uri: string, predicate: (diagnostics: Diagnostic[]) => boolean): Promise<Diagnostic[]> {
    const current = this.published.get(uri);
    if (current && predicate(current.diagnostics)) return Promise.resolve(current.diagnostics);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const latest = this.published.get(uri)?.diagnostics ?? [];
        reject(
          new Error(
            `timed out waiting for diagnostics on ${uri}; last seen: ${JSON.stringify(latest.map((d) => d.message))}`,
          ),
        );
      }, 30_000);

      this.waiters.push({
        predicate: (params) => params.uri === uri && predicate(params.diagnostics),
        resolve: () => {
          clearTimeout(timer);
          resolve(this.published.get(uri)!.diagnostics);
        },
      });
    });
  }

  dispose(): void {
    this.connection.dispose();
    this.child.kill();
  }
}

const DEPLOYMENT = ['apiVersion: apps/v1', 'kind: Deployment', 'metadata:', '  name: web', 'spec:', '  replicaz: 3'];

const HELM_RELEASE = [
  'apiVersion: helm.toolkit.fluxcd.io/v2',
  'kind: HelmRelease',
  'metadata:',
  '  name: cert-manager',
  'spec:',
  '  intervall: 20m0s',
];

const messagesAt = (diagnostics: Diagnostic[], line: number): string[] =>
  diagnostics.filter((d) => d.range.start.line === line).map((d) => d.message);

describe('kubeschema-lsp end to end', () => {
  let client: TestClient;

  beforeAll(async () => {
    client = new TestClient();
    await client.initialize('file:///tmp/kubeschema-e2e');
  });

  afterAll(() => client?.dispose());

  it('validates a resource against the schema its kind names', async () => {
    const uri = 'file:///tmp/kubeschema-e2e/deployment.yaml';
    client.didOpen(uri, `${DEPLOYMENT.join('\n')}\n`);

    const diagnostics = await client.waitForDiagnostics(uri, (d) => d.some((x) => x.message.includes('replicaz')));

    expect(messagesAt(diagnostics, 5).join(' ')).toContain('replicaz');
  });

  it('gives each document in a multi-document file its own schema', async () => {
    const uri = 'file:///tmp/kubeschema-e2e/multi.yaml';
    client.didOpen(uri, `${DEPLOYMENT.join('\n')}\n---\n${HELM_RELEASE.join('\n')}\n`);

    const diagnostics = await client.waitForDiagnostics(
      uri,
      (d) => d.some((x) => x.message.includes('replicaz')) && d.some((x) => x.message.includes('intervall')),
    );

    // `replicaz` is only wrong for a Deployment, `intervall` only for a HelmRelease. Both being
    // flagged, on their own lines, is what proves schemaSequence is applied per document.
    expect(messagesAt(diagnostics, 5).join(' ')).toContain('replicaz');
    expect(messagesAt(diagnostics, 12).join(' ')).toContain('intervall');
  });

  it('completes fields from the second document, not the first', async () => {
    const uri = 'file:///tmp/kubeschema-e2e/multi.yaml';

    const labels = await client.completion(uri, 12, 2);

    expect(labels).toContain('chart');
    expect(labels).toContain('interval');
    expect(labels).not.toContain('replicas');
  });

  it('labels the schema with the kind rather than the schema filename', async () => {
    const uri = 'file:///tmp/kubeschema-e2e/labelled.yaml';
    client.didOpen(uri, 'apiVersion: source.toolkit.fluxcd.io/v1\nkind: HelmRepository\nmetadata:\n  name: jetstack\n');

    await client.waitForDiagnostics(uri, () => true);

    // Two consumers, two different keys. The code lens calls getSchemaTitle, which prefers `name`;
    // the status bar reads whatever yaml/get/jsonSchema reports, which is only ever `title`.
    // Labelling one and not the other leaves the other showing a raw kubeschema:// URI.
    expect((await client.codeLensTitles(uri)).join(' ')).toContain('source.toolkit.fluxcd.io/v1 HelmRepository');

    const [schema] = await client.statusBarSchemas(uri);
    expect(schema?.name).toBe('source.toolkit.fluxcd.io/v1 HelmRepository');
  });

  it('re-resolves when the kind changes', async () => {
    const uri = 'file:///tmp/kubeschema-e2e/switching.yaml';
    client.didOpen(uri, 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: web\nspec:\n  chart: x\n');

    await client.waitForDiagnostics(uri, (d) => d.some((x) => x.message.includes('chart')));

    client.didChange(
      uri,
      2,
      'apiVersion: helm.toolkit.fluxcd.io/v2\nkind: HelmRelease\nmetadata:\n  name: web\nspec:\n  chart: x\n',
    );

    // `chart` is invalid on a Deployment and valid on a HelmRelease, so the complaint must go away.
    const after = await client.waitForDiagnostics(uri, (d) => !d.some((x) => x.message.includes('chart')));
    expect(after.some((d) => d.message.includes('chart'))).toBe(false);
  });

  it('tracks incremental edits, which is what editors actually send', async () => {
    const uri = 'file:///tmp/kubeschema-e2e/incremental.yaml';
    client.didOpen(uri, 'apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: demo\n');

    await client.waitForDiagnostics(uri, () => true);

    // Replace just `ConfigMap` with `Secret` on line 1.
    client.didChangeIncremental(
      uri,
      2,
      { start: { line: 1, character: 6 }, end: { line: 1, character: 15 } },
      'Secret\nstringData:\n  bad: [1]',
    );

    const diagnostics = await client.waitForDiagnostics(uri, (d) => d.length > 0);
    expect(diagnostics.map((d) => d.message).join(' ')).toMatch(/Incorrect type|string/i);
  });

  it('leaves non-Kubernetes YAML alone', async () => {
    const uri = 'file:///tmp/kubeschema-e2e/ci.yaml';
    client.didOpen(uri, 'name: build\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n');

    const diagnostics = await client.waitForDiagnostics(uri, () => true);
    expect(diagnostics).toHaveLength(0);
  });

  it('does not validate Go templates', async () => {
    const uri = 'file:///tmp/kubeschema-e2e/templated.yaml';
    client.didOpen(uri, 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: {{ .Release.Name }}\n');

    const diagnostics = await client.waitForDiagnostics(uri, () => true);
    expect(diagnostics.filter((d) => d.message.includes('Missing property'))).toHaveLength(0);
  });
});
