import { readdir, readFile } from 'node:fs/promises';
import { extname, join, relative, resolve } from 'node:path';

import {
  gvkKey,
  SchemaIndex,
  SchemaResolver,
  type DocInfo,
  type SchemaIndexData,
  type SchemaSource,
} from '@kubeschema/core';

import indexData from '../../../packages/core/data/index.json' with { type: 'json' };

const YAML_EXT = new Set(['.yaml', '.yml']);
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'target', '.terraform', 'vendor']);

interface Options {
  dir: string;
  failUnder?: number;
  checkUrls: boolean;
  verbose: boolean;
}

interface Stats {
  files: number;
  /** Files skipped whole because every document in them is a Go template. */
  filesSkipped: number;
  /** Sub-documents seen across files that were not skipped whole. */
  documents: number;
  docsEmpty: number;
  docsGoTemplate: number;
  docsNoGvk: number;
  resolved: number;
  bySource: Record<SchemaSource, number>;
  unresolved: Map<string, number>;
  urls: Set<string>;
}

/** Documents that are genuinely k8s resources, i.e. the ones we are on the hook for. */
function candidates(stats: Stats): number {
  return stats.documents - stats.docsEmpty - stats.docsGoTemplate - stats.docsNoGvk;
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const index = SchemaIndex.load(indexData as unknown as SchemaIndexData);
  const resolver = new SchemaResolver({ index });

  console.log(`index:   ${index.size} GVKs, kubernetes ${index.kubernetesVersion}`);
  console.log(`corpus:  ${options.dir}\n`);

  const stats = emptyStats();
  for await (const file of walk(options.dir)) {
    await scanFile(file, resolver, stats, options);
  }

  report(stats, options);

  if (options.checkUrls) await checkUrls(stats.urls);

  const total = candidates(stats);
  const pct = total === 0 ? 100 : (stats.resolved / total) * 100;
  if (options.failUnder !== undefined && pct < options.failUnder) {
    console.error(`\ncoverage ${pct.toFixed(1)}% is below --fail-under ${options.failUnder}`);
    process.exit(1);
  }
}

/**
 * Runs the real resolver rather than a copy of its rules, so this measures what an editor would
 * actually get. An earlier version reimplemented the "is it a template" check here and reported a
 * coverage number the extension did not deliver.
 */
async function scanFile(file: string, resolver: SchemaResolver, stats: Stats, options: Options): Promise<void> {
  const text = await readFile(file, 'utf8');
  stats.files++;

  const resolution = resolver.resolveFile(`file://${file}`, text);
  if (!resolution) {
    stats.filesSkipped++;
    return;
  }

  for (const doc of resolution.docs) {
    stats.documents++;

    if (doc.ref) {
      stats.resolved++;
      stats.bySource[doc.ref.source]++;
      stats.urls.add(doc.ref.url);
      continue;
    }

    switch (doc.reason) {
      case 'empty':
        stats.docsEmpty++;
        break;
      case 'go-template':
        stats.docsGoTemplate++;
        break;
      case 'no-gvk':
        stats.docsNoGvk++;
        break;
      default: {
        const key = doc.doc.gvk ? gvkKey(doc.doc.gvk) : 'unknown';
        stats.unresolved.set(key, (stats.unresolved.get(key) ?? 0) + 1);
        if (options.verbose) console.log(`  unresolved ${key}  ${describeLocation(file, options.dir, doc.doc)}`);
      }
    }
  }
}

function report(stats: Stats, options: Options): void {
  const total = candidates(stats);
  const pct = total === 0 ? 100 : (stats.resolved / total) * 100;

  console.log(
    `files: ${stats.files}   fully-templated files skipped: ${stats.filesSkipped}\n` +
      `documents: ${stats.documents}   of which  empty: ${stats.docsEmpty}   ` +
      `go-template: ${stats.docsGoTemplate}   not a resource: ${stats.docsNoGvk}`,
  );
  console.log(`resolved: ${stats.resolved}/${total} k8s documents (${pct.toFixed(1)}%)`);

  const bySource = (Object.entries(stats.bySource) as Array<[SchemaSource, number]>)
    .filter(([, n]) => n > 0)
    .map(([source, n]) => `${source} ${n}`)
    .join(', ');
  console.log(`by source: ${bySource || 'none'}`);

  if (stats.unresolved.size > 0) {
    console.log(`\nunresolved GVKs (${stats.unresolved.size} distinct):`);
    for (const [key, count] of [...stats.unresolved].sort((a, b) => b[1] - a[1])) {
      console.log(`  ${String(count).padStart(4)}  ${key}`);
    }
  }
}

/** HEAD every distinct resolved URL. Catches gaps like the missing standalone CRD schema. */
async function checkUrls(urls: Set<string>): Promise<void> {
  console.log(`\nchecking ${urls.size} distinct schema URLs…`);
  let bad = 0;

  for (const url of urls) {
    try {
      const response = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(20_000) });
      if (!response.ok) {
        bad++;
        console.log(`  ${response.status}  ${url}`);
      }
    } catch (error) {
      bad++;
      console.log(`  ERR  ${url}  ${(error as Error).message}`);
    }
  }

  console.log(bad === 0 ? '  all reachable' : `  ${bad} unreachable`);
  if (bad > 0) process.exitCode = 1;
}

async function* walk(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;
    if (SKIP_DIRS.has(entry.name)) continue;

    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(path);
    else if (entry.isFile() && YAML_EXT.has(extname(entry.name))) yield path;
  }
}

function describeLocation(file: string, root: string, doc: DocInfo): string {
  return `${relative(root, file)}:${doc.startLine + 1}`;
}

function emptyStats(): Stats {
  return {
    files: 0,
    filesSkipped: 0,
    documents: 0,
    docsEmpty: 0,
    docsGoTemplate: 0,
    docsNoGvk: 0,
    resolved: 0,
    bySource: { user: 0, extra: 0, core: 0, crd: 0 },
    unresolved: new Map(),
    urls: new Set(),
  };
}

function parseArgs(argv: string[]): Options {
  let dir = process.cwd();
  let failUnder: number | undefined;
  let checkUrls = false;
  let verbose = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dir') dir = argv[++i] ?? dir;
    else if (arg === '--fail-under') failUnder = Number(argv[++i]);
    else if (arg === '--check-urls') checkUrls = true;
    else if (arg === '--verbose') verbose = true;
  }

  return { dir: resolve(expandHome(dir)), failUnder, checkUrls, verbose };
}

function expandHome(path: string): string {
  return path.startsWith('~/') ? join(process.env.HOME ?? '', path.slice(2)) : path;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
