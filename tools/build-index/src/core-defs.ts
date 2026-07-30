interface GroupVersionKind {
  group?: string;
  version?: string;
  kind?: string;
}

interface Definition {
  'x-kubernetes-group-version-kind'?: GroupVersionKind[];
}

export interface CoreDefsResult {
  /** `group/version/Kind` -> definition name inside `_definitions.json`. */
  defs: Record<string, string>;
  /** Every definition name in the file, for invariant checking. */
  definitionNames: Set<string>;
}

/**
 * Pull GVKs out of kubernetes-json-schema's `_definitions.json`.
 *
 * This file — not the per-kind standalone schemas — is the source of truth for core types.
 * The standalone tree is incomplete: `customresourcedefinition-apiextensions-v1.json` simply
 * does not exist, while `_definitions.json` carries it (and everything else) with an
 * authoritative `x-kubernetes-group-version-kind` annotation.
 */
export async function collectCoreDefs(definitionsUrl: string): Promise<CoreDefsResult> {
  const body = await fetchText(definitionsUrl);
  const parsed = JSON.parse(body) as { definitions?: Record<string, Definition> };
  const definitions = parsed.definitions ?? {};

  const defs: Record<string, string> = {};
  const definitionNames = new Set(Object.keys(definitions));

  for (const [name, definition] of Object.entries(definitions)) {
    for (const gvk of definition['x-kubernetes-group-version-kind'] ?? []) {
      const { group = '', version, kind } = gvk;
      if (!version || !kind) continue;
      // `*List` wrappers are never authored by hand.
      if (kind.endsWith('List')) continue;

      const key = `${group}/${version}/${kind}`;
      // A kind can be annotated on several definitions across API group renames; the first
      // definition wins, and definitions are emitted in a stable order by the generator.
      if (!(key in defs)) defs[key] = name;
    }
  }

  return { defs, definitionNames };
}

/** Newest `vX.Y.Z-standalone-strict` directory, returned as the bare `vX.Y.Z`. */
export async function latestStandaloneStrictDir(base: string): Promise<string> {
  const body = await fetchText(
    'https://api.github.com/repos/yannh/kubernetes-json-schema/git/trees/master',
    { Accept: 'application/vnd.github+json' },
  );
  const tree = JSON.parse(body) as { tree: Array<{ path: string; type: string }> };

  const versions = tree.tree
    .filter((e) => e.type === 'tree' && /^v\d+\.\d+\.\d+-standalone-strict$/.test(e.path))
    .map((e) => e.path.replace('-standalone-strict', ''));

  if (versions.length === 0) throw new Error(`no standalone-strict directories found under ${base}`);

  versions.sort(compareSemver);
  return versions[0]!;
}

function compareSemver(a: string, b: string): number {
  const pa = a.slice(1).split('.').map(Number);
  const pb = b.slice(1).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export async function fetchText(url: string, headers: Record<string, string> = {}): Promise<string> {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'kubeschema-build-index', ...headers },
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`GET ${url} -> ${response.status} ${response.statusText}`);
  return response.text();
}
