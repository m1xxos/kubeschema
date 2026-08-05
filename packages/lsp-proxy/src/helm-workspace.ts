import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ChartIndex } from '@kubeschema/core';

/** Directories that never hold manifests and are expensive to walk. */
const SKIP = new Set(['node_modules', '.git', 'vendor', '.terraform', 'dist', 'target']);

/** A manifest bundle this large is not a HelmRelease, and reading it costs more than it returns. */
const MAX_FILE_BYTES = 512 * 1024;

/** Enough to cover a cluster repository without walking somebody's home directory. */
const MAX_FILES = 20_000;

/**
 * Builds the chart index for editors reached through the proxy.
 *
 * The VSCode extension gets this from `workspace.findFiles` and a file watcher. Here there is no
 * such API, so the roots come from the `initialize` request and the crawl is a plain directory
 * walk. Open documents keep the index current afterwards, through the same didOpen/didChange path
 * the proxy already mirrors.
 */
export async function crawlWorkspace(index: ChartIndex, roots: string[]): Promise<number> {
  let seen = 0;

  const walk = async (dir: string): Promise<void> => {
    if (seen >= MAX_FILES) return;

    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (seen >= MAX_FILES) return;
      const path = join(dir, entry.name);

      if (entry.isDirectory()) {
        if (!SKIP.has(entry.name) && !entry.name.startsWith('.')) await walk(path);
        continue;
      }
      if (!entry.isFile() || !/\.ya?ml$/.test(entry.name)) continue;

      seen++;
      try {
        const info = await stat(path);
        if (info.size > MAX_FILE_BYTES) continue;

        index.addFile(pathToFileURL(path).toString(), await readFile(path, 'utf8'));
      } catch {
        // Unreadable or vanished between listing and read.
      }
    }
  };

  for (const root of roots) await walk(root);
  return index.size;
}

/**
 * Workspace roots from an `initialize` request, paired with the git remote each came from.
 *
 * The remote is what lets a Flux `GitRepository` pointing at this very repository resolve to files
 * already on disk instead of a clone.
 */
export async function workspaceRoots(
  params: unknown,
): Promise<Array<{ root: string; remote?: string }>> {
  const init = params as
    | { rootUri?: string; rootPath?: string; workspaceFolders?: Array<{ uri: string }> }
    | undefined;

  const paths = new Set<string>();
  for (const folder of init?.workspaceFolders ?? []) {
    const path = toPath(folder.uri);
    if (path) paths.add(path);
  }
  if (paths.size === 0) {
    const path = init?.rootUri ? toPath(init.rootUri) : init?.rootPath;
    if (path) paths.add(path);
  }

  return Promise.all([...paths].map(async (root) => ({ root, remote: await originOf(root) })));
}

function toPath(uri: string): string | undefined {
  try {
    return uri.startsWith('file:') ? fileURLToPath(uri) : uri;
  } catch {
    return undefined;
  }
}

/** Read `origin` out of `.git/config` rather than shelling out to git. */
async function originOf(root: string): Promise<string | undefined> {
  try {
    const config = await readFile(join(root, '.git', 'config'), 'utf8');
    const section = /\[remote "origin"\]([\s\S]*?)(?:\n\[|$)/.exec(config);
    return section ? /url\s*=\s*(\S+)/.exec(section[1]!)?.[1] : undefined;
  } catch {
    return undefined;
  }
}
