import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type MessageConnection,
} from 'vscode-jsonrpc/node.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const BIN = fileURLToPath(new URL('../bin/kubeschema-lsp.mjs', import.meta.url));

/**
 * Helm chart values through the proxy — the path Zed, Neovim and Helix take.
 *
 * The VSCode suite proves the feature works when `redhat.vscode-yaml` supplies the schema; nothing
 * proved it here, where the same core code is reached over stdio instead. The two differ in the
 * parts most likely to break: the workspace crawl starts from `initialize`'s `rootUri` rather than
 * from a VSCode API, and the content reply carrying the chart schema travels as a JSON-RPC
 * response rather than a resolved Promise.
 *
 * The chart is a directory in a temporary workspace, so this needs no registry and no network.
 */
const CHART_VALUES = `# -- Number of replicas to run.
replicaCount: 1

# -- Image pull policy used by the deployment.
pullPolicy: IfNotPresent

# -- Name of an existing Secret holding the ssh keys.
existingSshConfigSecret: null

ipam:
  # -- Configure IP Address Management mode.
  mode: cluster-pool
`;

const CHART_SCHEMA = JSON.stringify({
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  required: ['replicaCount'],
  properties: {
    replicaCount: { type: 'integer' },
    pullPolicy: { type: 'string', enum: ['Always', 'IfNotPresent', 'Never'] },
    ipam: {
      type: 'object',
      properties: { mode: { type: 'string', enum: ['cluster-pool', 'kubernetes'] } },
    },
  },
});

/**
 * Built line by line so the indentation the cursor sits at is explicit.
 *
 * The last line is a blank one indented into `spec.values`, which is where completion is asked
 * for — a position an editor reaches by pressing Enter after `replicaCount: 2`.
 */
const RELEASE_LINES = [
  '# kubeschema: chart=./charts/demo',
  'apiVersion: helm.toolkit.fluxcd.io/v2',
  'kind: HelmRelease',
  'metadata:',
  '  name: demo',
  'spec:',
  '  interval: 20m0s',
  '  chart:',
  '    spec:',
  '      chart: demo',
  '      version: 1.0.0',
  '      sourceRef:',
  '        kind: HelmRepository',
  '        name: demo',
  '  values:',
  '    replicaCount: 2',
  '    ',
];

const RELEASE = `${RELEASE_LINES.join('\n')}\n`;

/** The blank indented line inside `spec.values`, and the column its indent ends at. */
const VALUES_LINE = RELEASE_LINES.length - 1;
const VALUES_COLUMN = 4;

/** The start of a key under `spec:`, where the resource's own fields are offered. */
const SPEC_LINE = RELEASE_LINES.indexOf('  interval: 20m0s');
const SPEC_COLUMN = 2;

interface CompletionItem {
  label: string;
  documentation?: string | { value: string };
}

class TestClient {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly connection: MessageConnection;

  constructor() {
    this.child = spawn(process.execPath, [BIN, '--stdio'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.connection = createMessageConnection(
      new StreamMessageReader(this.child.stdout),
      new StreamMessageWriter(this.child.stdin),
    );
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
    void this.connection.sendNotification('workspace/didChangeConfiguration', {
      settings: { yaml: { validate: true, completion: true, schemaStore: { enable: false } } },
    });
  }

  didOpen(uri: string, text: string): void {
    void this.connection.sendNotification('textDocument/didOpen', {
      textDocument: { uri, languageId: 'yaml', version: 1, text },
    });
  }

  async completion(uri: string, line: number, character: number): Promise<CompletionItem[]> {
    const result = await this.connection.sendRequest<{ items?: CompletionItem[] } | CompletionItem[]>(
      'textDocument/completion',
      { textDocument: { uri }, position: { line, character } },
    );
    return Array.isArray(result) ? result : (result?.items ?? []);
  }

  /**
   * Retry until the chart has been fetched.
   *
   * The first schema request may answer before the download finishes, and the workspace crawl runs
   * in the background too — so an empty first answer is expected rather than a failure.
   */
  async completionEventually(
    uri: string,
    line: number,
    character: number,
    wanted: string,
  ): Promise<CompletionItem[]> {
    let last: CompletionItem[] = [];

    for (let attempt = 0; attempt < 20; attempt++) {
      last = await this.completion(uri, line, character);
      if (last.some((item) => item.label === wanted)) return last;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    throw new Error(`never offered "${wanted}"; last saw ${JSON.stringify(last.map((i) => i.label))}`);
  }

  async codeLensTitles(uri: string): Promise<string[]> {
    const lenses = await this.connection.sendRequest<Array<{ command?: { title: string } }>>(
      'textDocument/codeLens',
      { textDocument: { uri } },
    );
    return (lenses ?? []).map((lens) => lens.command?.title ?? '');
  }

  dispose(): void {
    this.connection.dispose();
    this.child.kill();
  }
}

function documentationOf(item: CompletionItem | undefined): string {
  const documentation = item?.documentation;
  if (!documentation) return '';
  return typeof documentation === 'string' ? documentation : documentation.value;
}

describe('Helm chart values over the proxy', () => {
  let client: TestClient;
  let root: string;
  let releaseUri: string;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'kubeschema-helm-'));
    await mkdir(join(root, 'charts', 'demo'), { recursive: true });
    await writeFile(join(root, 'charts', 'demo', 'Chart.yaml'), 'apiVersion: v2\nname: demo\nversion: 1.0.0\n');
    await writeFile(join(root, 'charts', 'demo', 'values.yaml'), CHART_VALUES);
    await writeFile(join(root, 'charts', 'demo', 'values.schema.json'), CHART_SCHEMA);
    await writeFile(join(root, 'release.yaml'), RELEASE);

    releaseUri = pathToFileURL(join(root, 'release.yaml')).toString();

    client = new TestClient();
    await client.initialize(pathToFileURL(root).toString());
    client.didOpen(releaseUri, RELEASE);
  }, 60_000);

  afterAll(() => client?.dispose());


  it('completes chart values inside spec.values, without displacing the resource schema', async () => {
    // `spec.values` is `x-kubernetes-preserve-unknown-fields` in the CRD, so anything offered there
    // can only have come from the chart. The chart schema arrives as a second `allOf` branch rather
    // than in place of the CRD's, so both have to answer — asserted together, because asserting
    // them in separate cases makes the result depend on which ran first.
    const values = await client.completionEventually(releaseUri, VALUES_LINE, VALUES_COLUMN, 'ipam');
    expect(values.map((item) => item.label)).toContain('existingSshConfigSecret');

    const resource = await client.completionEventually(releaseUri, SPEC_LINE, SPEC_COLUMN, 'chartRef');
    expect(resource.map((item) => item.label)).toContain('interval');
  });

  it('carries the chart’s documentation with the completion', async () => {
    // `replicaCount` is already written in the document, and the server does not re-offer a key a
    // document already has — so the assertion has to name one still missing.
    const items = await client.completionEventually(releaseUri, VALUES_LINE, VALUES_COLUMN, 'pullPolicy');
    const pullPolicy = items.find((item) => item.label === 'pullPolicy');

    // The schema declares a type and an enum for this key; the sentence is only in values.yaml.
    expect(documentationOf(pullPolicy)).toContain('Image pull policy');
  });

  it('writes a key with a null default as a key, colon and all', async () => {
    const items = await client.completionEventually(releaseUri, VALUES_LINE, VALUES_COLUMN, 'existingSshConfigSecret');
    const item = items.find((i) => i.label === 'existingSshConfigSecret') as
      | { insertText?: string }
      | undefined;

    expect(item?.insertText ?? '').toMatch(/^existingSshConfigSecret:/);
  });

  it('names the chart in the label above the document', async () => {
    await client.completionEventually(releaseUri, VALUES_LINE, VALUES_COLUMN, 'ipam');

    expect((await client.codeLensTitles(releaseUri)).join(' ')).toContain('demo');
  });

});
