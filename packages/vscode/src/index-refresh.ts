import type { SchemaIndexData } from '@kubeschema/core';
import * as vscode from 'vscode';

/**
 * Where a newer index is fetched from: the file this repository generates and commits.
 *
 * The bundled copy ages the moment it ships, and CRDs appear far more often than extension
 * releases do. Pulling the generated index directly means a new operator's CRDs become available
 * without waiting for a version bump.
 */
const INDEX_URL =
  'https://raw.githubusercontent.com/m1xxos/k8s-coding-extension/main/packages/core/data/index.json';

const STORED_INDEX = 'index.json';

export interface IndexSource {
  data: SchemaIndexData;
  /** Where it came from, for the status line. */
  origin: 'bundled' | 'downloaded';
  generatedAt: string;
}

/** The newest index available locally: a previously downloaded one, else the bundled copy. */
export async function loadIndex(
  context: vscode.ExtensionContext,
  bundled: SchemaIndexData,
): Promise<IndexSource> {
  try {
    const stored = await vscode.workspace.fs.readFile(storedUri(context));
    const data = JSON.parse(Buffer.from(stored).toString('utf8')) as SchemaIndexData;

    // A downloaded index that is somehow older than the bundled one is not an upgrade.
    if (data.schemaVersion === bundled.schemaVersion && data.generatedAt > bundled.generatedAt) {
      return { data, origin: 'downloaded', generatedAt: data.generatedAt };
    }
  } catch {
    // Nothing downloaded yet, or it is unreadable; the bundled copy is the answer either way.
  }

  return { data: bundled, origin: 'bundled', generatedAt: bundled.generatedAt };
}

/**
 * Download a fresh index and store it.
 *
 * Returns the new data on success. A refusal to overwrite a good index with a broken download is
 * deliberate: losing schema resolution entirely is worse than running a week-old index.
 */
export async function refreshIndex(
  context: vscode.ExtensionContext,
  bundled: SchemaIndexData,
): Promise<SchemaIndexData> {
  const response = await fetch(INDEX_URL, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`GET ${INDEX_URL} -> ${response.status} ${response.statusText}`);

  const body = await response.text();
  const data = JSON.parse(body) as SchemaIndexData;

  if (data.schemaVersion !== bundled.schemaVersion) {
    throw new Error(
      `the published index is schemaVersion ${data.schemaVersion}, this extension reads ${bundled.schemaVersion} — update Kubeschema`,
    );
  }
  if (!data.crd?.groups || !data.core?.defs) throw new Error('the downloaded index is missing its entries');

  await vscode.workspace.fs.createDirectory(context.globalStorageUri);
  await vscode.workspace.fs.writeFile(storedUri(context), Buffer.from(body, 'utf8'));

  return data;
}

/** Forget the downloaded index, falling back to the bundled one. */
export async function resetIndex(context: vscode.ExtensionContext): Promise<void> {
  try {
    await vscode.workspace.fs.delete(storedUri(context));
  } catch {
    // Nothing stored.
  }
}

export function countGvks(data: SchemaIndexData): number {
  const crd = Object.values(data.crd.groups).reduce(
    (total, kinds) => total + Object.values(kinds).reduce((n, entry) => n + entry.v.length, 0),
    0,
  );
  return crd + Object.keys(data.core.defs).length + data.extras.length;
}

function storedUri(context: vscode.ExtensionContext): vscode.Uri {
  return vscode.Uri.joinPath(context.globalStorageUri, STORED_INDEX);
}
