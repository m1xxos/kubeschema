import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';

import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from 'vscode-jsonrpc/node.js';
import { afterEach, describe, expect, it } from 'vitest';

const BIN = process.env.KUBESCHEMA_TEST_BIN || fileURLToPath(new URL('../bin/kubeschema-lsp.mjs', import.meta.url));

interface Diagnostic {
  range: { start: { line: number; character: number } };
  message: string;
}

interface CompletionItem {
  label: string;
  detail?: string;
  insertTextFormat?: number;
  textEdit?: { newText: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } };
}

interface ConfigurationItem {
  section?: string;
}

/**
 * A client that behaves the way Zed does, which is not how VSCode does.
 *
 * Three differences matter, and all three are load-bearing for us:
 *
 * - Settings arrive as answers to `workspace/configuration` requests the server *pulls*, rather
 *   than a `workspace/didChangeConfiguration` notification the client *pushes*. The proxy only
 *   snoops the push, so everything it needs has to come through `initializationOptions` — which is
 *   exactly what the Zed extension fills in.
 * - Text is synchronised incrementally.
 * - The process is spawned by absolute path from an unrelated working directory, under Zed's
 *   managed Node rather than whatever is on PATH.
 */
class ZedLikeClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly connection: MessageConnection;
  private readonly published = new Map<string, Diagnostic[]>();
  private readonly versions = new Map<string, number>();

  /** Everything the server asked us for, so a test can assert the pull happened. */
  openedUrl?: string;
  readonly configurationRequests: string[] = [];

  constructor(private readonly settings: Record<string, unknown>) {
    this.child = spawn(process.execPath, [BIN, '--stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      // Zed does not run language servers from the project directory.
      cwd: tmpdir(),
      // A deliberately bare environment: the proxy must not depend on a `node` on PATH.
      env: { PATH: '/usr/bin:/bin', HOME: process.env.HOME ?? '' },
    });

    this.connection = createMessageConnection(
      new StreamMessageReader(this.child.stdout),
      new StreamMessageWriter(this.child.stdin),
    );

    this.connection.onNotification('textDocument/publishDiagnostics', (params: { uri: string; diagnostics: Diagnostic[] }) => {
      this.published.set(params.uri, params.diagnostics);
    });

    // The pull-based half of the protocol.
    this.connection.onRequest('workspace/configuration', (params: { items: ConfigurationItem[] }) => {
      return params.items.map((item) => {
        this.configurationRequests.push(item.section ?? '');
        return item.section ? this.settings[item.section] ?? null : this.settings;
      });
    });

    this.connection.onRequest('window/showDocument', (p: { uri: string; external: boolean }) => {
      if (p.external) this.openedUrl = p.uri;
      return { success: p.external };
    });
    this.connection.listen();
  }

  async initialize(rootUri: string, initializationOptions: unknown): Promise<void> {
    await this.connection.sendRequest('initialize', {
      processId: process.pid,
      rootUri,
      capabilities: {
        workspace: { configuration: true, didChangeConfiguration: { dynamicRegistration: true } },
        textDocument: {
          synchronization: { dynamicRegistration: true },
          publishDiagnostics: {},
          completion: { completionItem: { snippetSupport: true } },
        },
      },
      initializationOptions,
    });
    void this.connection.sendNotification('initialized', {});
  }

  didOpen(uri: string, text: string): void {
    this.versions.set(uri, 1);
    void this.connection.sendNotification('textDocument/didOpen', {
      textDocument: { uri, languageId: 'yaml', version: 1, text },
    });
  }

  /** Incremental, as Zed sends. */
  didChange(uri: string, range: { start: { line: number; character: number }; end: { line: number; character: number } }, text: string): void {
    const version = (this.versions.get(uri) ?? 1) + 1;
    this.versions.set(uri, version);
    void this.connection.sendNotification('textDocument/didChange', {
      textDocument: { uri, version },
      contentChanges: [{ range, text }],
    });
  }

  codeActions(uri: string, line: number, length: number): Promise<Array<{ title: string; command?: { command: string; arguments: unknown[] } }>> {
    return this.connection.sendRequest('textDocument/codeAction', {
      textDocument: { uri },
      range: { start: { line, character: 0 }, end: { line, character: length } },
      context: { diagnostics: [] },
    });
  }

  execute(command: { command: string; arguments: unknown[] }) {
    return this.connection.sendRequest('workspace/executeCommand', command);
  }

  async completions(uri: string, line: number, character: number): Promise<CompletionItem[]> {
    const result = await this.connection.sendRequest<{ items?: CompletionItem[] } | CompletionItem[]>(
      'textDocument/completion',
      { textDocument: { uri }, position: { line, character } },
    );
    return Array.isArray(result) ? result : (result?.items ?? []);
  }

  waitForDiagnostics(uri: string, predicate: (d: Diagnostic[]) => boolean, timeoutMs = 30_000): Promise<Diagnostic[]> {
    const current = this.published.get(uri);
    if (current && predicate(current)) return Promise.resolve(current);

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

const HELM_RELEASE = [
  'apiVersion: helm.toolkit.fluxcd.io/v2',
  'kind: HelmRelease',
  'metadata:',
  '  name: cert-manager',
  'spec:',
  '  interval: 20m0s',
].join('\n');

describe('driven the way Zed drives it', () => {
  let client: ZedLikeClient | undefined;

  afterEach(() => {
    client?.dispose();
    client = undefined;
  });

  it('inserts the curated Deployment snippet into an empty document or after a separator', async () => {
    client = new ZedLikeClient({});
    await client.initialize('file:///tmp/kubeschema-zed', {});
    const uri = 'file:///tmp/kubeschema-zed/templates.yaml';
    client.didOpen(uri, '');
    const empty = await client.completions(uri, 0, 0);
    expect(empty.some((item) => item.label === 'Deployment')).toBe(true);

    const start = { line: 0, character: 0 };
    client.didChange(uri, { start, end: start }, 'kind: Pod\n---\n# New resource\nDepl');
    const items = await client.completions(uri, 3, 4);
    const deployment = items.find((item) => item.label === 'Deployment' && item.detail === 'apps/v1');
    expect(deployment?.insertTextFormat).toBe(2);
    expect(deployment?.textEdit?.range).toEqual({ start: { line: 3, character: 0 }, end: { line: 3, character: 4 } });
    expect(deployment?.textEdit?.newText).toContain('kind: Deployment');
    expect(deployment?.textEdit?.newText).toMatch(/\$\{1:/);
    expect(deployment?.textEdit?.newText).toMatch(/\$0$/);
  });

  it('offers chart fields without resource templates in an empty values.yaml', async () => {
    const schema = new URL('../../vscode/test/fixtures/charts/demo/values.schema.json', import.meta.url).href;
    const yaml = { schemas: { [schema]: ['**/values.yaml'] }, schemaStore: { enable: false } };
    client = new ZedLikeClient({ yaml });
    await client.initialize('file:///tmp/kubeschema-zed', { yaml });
    const uri = 'file:///tmp/kubeschema-zed/demo/values.yaml';
    client.didOpen(uri, '');
    await client.waitForDiagnostics(uri, () => true);
    const labels = (await client.completions(uri, 0, 0)).map((item) => item.label);
    expect(labels).toContain('replicaCount');
    expect(labels).not.toContain('Deployment');
  });

  it('completes a partially typed root field in a Longhorn VolumeAttachment', async () => {
    client = new ZedLikeClient({});
    await client.initialize('file:///tmp/kubeschema-zed', {});
    const uri = 'file:///tmp/kubeschema-zed/asda.yaml';
    client.didOpen(uri, 'apiVersion: longhorn.io/v1beta2\nkind: VolumeAttachment\nmetadata:\n  name:\n');
    const start = { line: 4, character: 0 };
    client.didChange(uri, { start, end: start }, 'spe');
    const items = await client.completions(uri, 4, 3);
    expect(items.map((item) => item.label)).toContain('spec');
    client.didChange(uri, { start, end: { line: 4, character: 3 } }, 'sta');
    const next = await client.completions(uri, 4, 3);
    expect(next.map((item) => item.label)).toContain('status');
  });

  it('opens the selected chart on Artifact Hub through the editor', async () => {
    client = new ZedLikeClient({});
    await client.initialize('file:///tmp/kubeschema-zed', {});
    const uri = 'file:///tmp/kubeschema-zed/values.yaml';
    client.didOpen(uri, '# kubeschema: chart=./charts/demo\nreplicas: 3');
    const actions = await client.codeActions(uri, 1, 0);
    const action = actions.find((a) => a.title.includes('demo on Artifact Hub'));
    expect(action?.command).toBeDefined();
    await client.execute(action!.command!);
    expect(client.openedUrl).toBe('https://artifacthub.io/packages/search?kind=0&ts_query_web=demo');
  });

  it('offers block string actions without VSCode indentation settings', async () => {
    const yaml = { format: { printWidth: 40 }, schemaStore: { enable: false } };
    client = new ZedLikeClient({ yaml });
    await client.initialize('file:///tmp/kubeschema-zed', { yaml });
    const uri = 'file:///tmp/kubeschema-zed/string.yaml';
    const line = '  value: "' + 'long value '.repeat(10) + '"';
    client.didOpen(uri, 'data:\n' + line);
    await client.waitForDiagnostics(uri, () => true);
    const actions = await client.codeActions(uri, 1, line.length);
    expect(actions.some((action) => action.title.includes('folded block string'))).toBe(true);
  });

  it('resolves schemas with settings supplied only through initializationOptions', async () => {
    // No didChangeConfiguration is ever sent — this is the whole point.
    client = new ZedLikeClient({ yaml: { validate: true, schemaStore: { enable: false } } });
    await client.initialize('file:///tmp/kubeschema-zed', {
      yaml: { validate: true, schemaStore: { enable: false } },
      kubeschema: { trace: false },
    });

    const uri = 'file:///tmp/kubeschema-zed/release.yaml';
    client.didOpen(uri, `${HELM_RELEASE}\n  intervall: 5m\n`);

    const diagnostics = await client.waitForDiagnostics(uri, (all) => all.some((d) => d.message.includes('intervall')));
    expect(diagnostics.some((d) => d.message.includes('intervall'))).toBe(true);
  });

  it('honours kubeschema.ignore passed through initializationOptions', async () => {
    client = new ZedLikeClient({});
    await client.initialize('file:///tmp/kubeschema-zed', {
      yaml: { validate: true, schemaStore: { enable: false } },
      kubeschema: { ignore: ['**/skipped/**'] },
    });

    const ignored = 'file:///tmp/kubeschema-zed/skipped/release.yaml';
    const watched = 'file:///tmp/kubeschema-zed/watched/release.yaml';
    client.didOpen(ignored, `${HELM_RELEASE}\n  intervall: 5m\n`);
    client.didOpen(watched, `${HELM_RELEASE}\n  intervall: 5m\n`);

    await client.waitForDiagnostics(watched, (all) => all.some((d) => d.message.includes('intervall')));

    // The ignored one has had at least as long to produce diagnostics and must have none.
    await expect(client.waitForDiagnostics(ignored, (all) => all.length > 0, 2000)).rejects.toThrow(/timed out/);
  });

  it('completes fields after an incremental edit', async () => {
    client = new ZedLikeClient({});
    await client.initialize('file:///tmp/kubeschema-zed', {
      yaml: { validate: true, completion: true, schemaStore: { enable: false } },
    });

    const uri = 'file:///tmp/kubeschema-zed/incremental.yaml';
    client.didOpen(uri, `${HELM_RELEASE}\n`);

    // Append a fresh indented line the way an editor would, one range edit at a time.
    client.didChange(uri, { start: { line: 6, character: 0 }, end: { line: 6, character: 0 } }, '  cha');

    await new Promise((resolve) => setTimeout(resolve, 2500));
    const labels = (await client.completions(uri, 6, 5)).map((item) => item.label);

    expect(labels).toContain('chartRef');
  });

  it('answers the server’s configuration pull rather than ignoring it', async () => {
    client = new ZedLikeClient({ yaml: { validate: true, schemaStore: { enable: false } } });
    await client.initialize('file:///tmp/kubeschema-zed', { yaml: { validate: true } });

    const uri = 'file:///tmp/kubeschema-zed/pull.yaml';
    client.didOpen(uri, `${HELM_RELEASE}\n  intervall: 5m\n`);
    await client.waitForDiagnostics(uri, (all) => all.some((d) => d.message.includes('intervall')));

    // Proves the proxy forwards workspace/configuration both ways instead of swallowing it.
    expect(client.configurationRequests).toContain('yaml');
  });
});
