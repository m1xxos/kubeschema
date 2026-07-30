import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { SchemaIndexData } from '@kubeschema/core';

import { collectCatalogKinds } from './crd-catalog.js';
import { collectCoreDefs, latestStandaloneStrictDir } from './core-defs.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../../..');
const DATA = resolve(HERE, '../data');
const OUT = resolve(REPO, 'packages/core/data/index.json');

const CORE_BASE = 'https://raw.githubusercontent.com/yannh/kubernetes-json-schema/master';
const CRD_BASE = 'https://raw.githubusercontent.com/datreeio/CRDs-catalog/main';
const CRD_MIRROR = 'https://datreeio.github.io/CRDs-catalog';
const CRD_TARBALL = 'https://codeload.github.com/datreeio/CRDs-catalog/tar.gz/refs/heads/main';
const DEFINITIONS_FILE = '_definitions.json';

interface ExtraEntry {
  gvk: string;
  url: string;
  pointer?: string;
  name?: string;
  clusterScoped?: boolean;
  comment?: string;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));

  const k8sVersion = args.k8sVersion ?? (await latestStandaloneStrictDir(CORE_BASE));
  console.log(`core:    kubernetes ${k8sVersion}`);

  const definitionsUrl = `${CORE_BASE}/${k8sVersion}-standalone-strict/${DEFINITIONS_FILE}`;
  const { defs, definitionNames } = await collectCoreDefs(definitionsUrl);
  console.log(`core:    ${Object.keys(defs).length} GVKs from ${DEFINITIONS_FILE}`);

  const catalog = await collectCatalogKinds(CRD_TARBALL, await loadCasingFallback());
  console.log(
    `crd:     ${catalog.schemaCount} schemas, ${Object.keys(catalog.groups).length} groups, ` +
      `${catalog.casingMisses.length} kinds needed a casing fallback`,
  );

  const extras: ExtraEntry[] = JSON.parse(await readFile(resolve(DATA, 'extras.json'), 'utf8'));
  const clusterScoped: string[] = JSON.parse(await readFile(resolve(DATA, 'cluster-scoped.json'), 'utf8'));
  console.log(`extras:  ${extras.length} curated entries`);

  const index: SchemaIndexData = {
    schemaVersion: 3,
    generatedAt: new Date().toISOString(),
    core: {
      base: CORE_BASE,
      k8sVersion,
      dir: '{k8sVersion}-standalone-strict',
      definitionsFile: DEFINITIONS_FILE,
      defs,
      clusterScoped: [...clusterScoped].sort(),
    },
    crd: { base: CRD_BASE, mirror: CRD_MIRROR, groups: catalog.groups },
    extras: extras.map(({ comment: _comment, ...rest }) => rest),
  };

  assertInvariants(index, definitionNames);

  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, `${JSON.stringify(index, null, 0)}\n`, 'utf8');

  const bytes = Buffer.byteLength(JSON.stringify(index));
  console.log(`\nwrote ${OUT} (${(bytes / 1024).toFixed(0)} KB)`);

  if (catalog.casingMisses.length > 0) {
    const report = resolve(DATA, 'casing-misses.txt');
    await writeFile(report, `${catalog.casingMisses.join('\n')}\n`, 'utf8');
    console.log(
      `\n${catalog.casingMisses.length} kinds fell back to naive casing; see ${report}.\n` +
        `Add the correct CamelCase to data/kind-casing.json for any that matter.`,
    );
  }
}

/**
 * Fail the build rather than shipping an index that resolves to 404s. The missing
 * `customresourcedefinition-apiextensions-v1.json` in kubernetes-json-schema is exactly the kind
 * of silent gap this catches.
 */
function assertInvariants(index: SchemaIndexData, definitionNames: Set<string>): void {
  const problems: string[] = [];

  for (const [key, defName] of Object.entries(index.core.defs)) {
    if (!definitionNames.has(defName)) problems.push(`core.defs["${key}"] -> unknown definition "${defName}"`);
    if (key.split('/').length !== 3) problems.push(`core.defs key "${key}" is not group/version/Kind`);
  }

  const seen = new Set(Object.keys(index.core.defs));
  for (const extra of index.extras) {
    if (extra.gvk.split('/').length !== 3) problems.push(`extras key "${extra.gvk}" is not group/version/Kind`);
    if (seen.has(extra.gvk)) problems.push(`extras entry "${extra.gvk}" duplicates a core definition`);
    seen.add(extra.gvk);
  }

  for (const [group, kinds] of Object.entries(index.crd.groups)) {
    for (const [kindLower, entry] of Object.entries(kinds)) {
      if (entry.v.length === 0) problems.push(`crd ${group}/${kindLower} has no versions`);
      if (entry.k.toLowerCase() !== kindLower) {
        problems.push(`crd ${group}/${kindLower} casing "${entry.k}" does not lowercase to its key`);
      }
    }
  }

  if (problems.length > 0) {
    console.error(`\nindex invariants failed (${problems.length}):`);
    for (const p of problems.slice(0, 20)) console.error(`  - ${p}`);
    if (problems.length > 20) console.error(`  … and ${problems.length - 20} more`);
    process.exit(1);
  }
}

async function loadCasingFallback(): Promise<Record<string, string>> {
  const raw = JSON.parse(await readFile(resolve(DATA, 'kind-casing.json'), 'utf8'));
  return raw.kinds ?? {};
}

function parseArgs(argv: string[]): { k8sVersion?: string } {
  const out: { k8sVersion?: string } = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--k8s-version') out.k8sVersion = argv[++i];
  }
  return out;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
