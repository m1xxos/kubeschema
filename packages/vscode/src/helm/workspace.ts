import { ChartIndex, type ChartLocation } from '@kubeschema/core';
import { minimatch } from 'minimatch';
import * as vscode from 'vscode';

import type { HelmConfig } from '../config.js';

/** Files worth reading twice: the crawl is cheap, but not free on a large monorepo. */
const CRAWL_GLOB = '**/*.{yaml,yml}';
const CRAWL_EXCLUDE = '**/{node_modules,.git,vendor}/**';

/** A large manifest bundle is never a HelmRelease, and reading it costs more than it can return. */
const MAX_FILE_BYTES = 512 * 1024;

/**
 * Keeps a {@link ChartIndex} in step with the files on disk.
 *
 * The crawl is what makes `sourceRef: {name: cilium}` mean something: the URL lives in another
 * file, and the schema request that needs it is synchronous. Running it in the background at
 * activation means the first few keystrokes in a freshly opened workspace may resolve to nothing,
 * which the provider's index-revision check turns into a re-resolve rather than a wrong answer.
 */
export class ChartWorkspace implements vscode.Disposable {
  readonly index = new ChartIndex();
  private readonly disposables: vscode.Disposable[] = [];
  private crawled = false;

  constructor(private readonly onChanged: () => void) {
    const watcher = vscode.workspace.createFileSystemWatcher(CRAWL_GLOB);

    this.disposables.push(
      watcher,
      watcher.onDidCreate((uri) => void this.addFile(uri)),
      watcher.onDidChange((uri) => void this.addFile(uri)),
      watcher.onDidDelete((uri) => this.remove(uri)),

      // An unsaved edit counts: adding a HelmRepository should work before the file is written.
      vscode.workspace.onDidChangeTextDocument((event) => {
        if (event.document.languageId === 'yaml') this.add(event.document.uri, event.document.getText());
      }),
      vscode.workspace.onDidOpenTextDocument((document) => {
        if (document.languageId === 'yaml') this.add(document.uri, document.getText());
      }),
    );
  }

  /** Read every YAML file in the workspace once. Safe to call again after a folder change. */
  async crawl(): Promise<number> {
    const uris = await vscode.workspace.findFiles(CRAWL_GLOB, CRAWL_EXCLUDE);

    await Promise.all(uris.map((uri) => this.addFile(uri)));
    this.crawled = true;
    this.onChanged();

    return this.index.size;
  }

  get ready(): boolean {
    return this.crawled;
  }

  private async addFile(uri: vscode.Uri): Promise<void> {
    try {
      const stat = await vscode.workspace.fs.stat(uri);
      if (stat.size > MAX_FILE_BYTES) return;

      const bytes = await vscode.workspace.fs.readFile(uri);
      this.add(uri, Buffer.from(bytes).toString('utf8'));
    } catch {
      // Deleted between the listing and the read, or unreadable. Either way, nothing to index.
    }
  }

  private add(uri: vscode.Uri, text: string): void {
    const before = this.index.version;
    this.index.addFile(uri.toString(), text);
    if (this.index.version !== before && this.crawled) this.onChanged();
  }

  private remove(uri: vscode.Uri): void {
    this.index.removeFile(uri.toString());
    this.onChanged();
  }

  dispose(): void {
    for (const disposable of this.disposables) disposable.dispose();
  }
}

/**
 * Workspace roots paired with the git remote they came from.
 *
 * A Flux `GitRepository` that points at the repository being edited means the chart is already on
 * disk — `chart: ./assets/vault` is the shape — so matching remotes turns a clone into a file read.
 */
export async function workspaceRemotes(): Promise<Array<{ root: string; remote?: string }>> {
  const folders = vscode.workspace.workspaceFolders ?? [];

  return Promise.all(
    folders.map(async (folder) => ({
      root: folder.uri.fsPath,
      remote: await originOf(folder.uri),
    })),
  );
}

/** Read `origin` straight out of `.git/config`, without depending on the git extension. */
async function originOf(root: vscode.Uri): Promise<string | undefined> {
  try {
    const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(root, '.git', 'config'));
    const config = Buffer.from(bytes).toString('utf8');

    const section = /\[remote "origin"\]([\s\S]*?)(?:\n\[|$)/.exec(config);
    return section ? /url\s*=\s*(\S+)/.exec(section[1]!)?.[1] : undefined;
  } catch {
    return undefined;
  }
}

/** Turn the `kubeschema.helm.values` setting into overrides the provider can apply. */
export function valuesOverrides(
  helm: HelmConfig,
): Array<{ matches: (uri: string) => boolean; location: ChartLocation }> {
  const overrides: Array<{ matches: (uri: string) => boolean; location: ChartLocation }> = [];

  for (const [glob, reference] of Object.entries(helm.values)) {
    const location = parseChartReference(reference);
    if (!location) continue;

    overrides.push({
      matches: (uriString: string) => {
        try {
          const uri = vscode.Uri.parse(uriString);
          if (uri.scheme !== 'file') return false;

          const relative = vscode.workspace.asRelativePath(uri, false);
          return minimatch(relative, glob, { dot: true }) || minimatch(uri.fsPath, glob, { dot: true });
        } catch {
          return false;
        }
      },
      location,
    });
  }

  return overrides;
}

/**
 * `oci://host/path:1.2.3` or `https://repo/url#chart:1.2.3`.
 *
 * Two spellings because the two kinds of repository identify a chart differently: an OCI
 * reference is a path, while a classic repository needs the chart name separately from its URL.
 */
export function parseChartReference(reference: string): ChartLocation | undefined {
  const [base, version] = splitVersion(reference.trim());

  if (base.startsWith('oci://')) return { type: 'oci', ref: base, version };

  const hash = base.indexOf('#');
  if (hash === -1) return undefined;

  const repoUrl = base.slice(0, hash);
  const chart = base.slice(hash + 1);
  return repoUrl && chart ? { type: 'http', repoUrl, chart, version } : undefined;
}

/** Split on the last colon, which is never part of a scheme because a path always follows one. */
function splitVersion(reference: string): [string, string | undefined] {
  const colon = reference.lastIndexOf(':');
  if (colon <= reference.indexOf('://') + 2) return [reference, undefined];

  return [reference.slice(0, colon), reference.slice(colon + 1)];
}
