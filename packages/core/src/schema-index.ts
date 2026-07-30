import {
  displayNameFor,
  parseGvkKey,
  SOURCE_PRECEDENCE,
  type GVK,
  type ResolvedRef,
  type SchemaIndexData,
} from './types.js';
import { compareK8sVersions } from './version.js';

export interface SourceToggles {
  core: boolean;
  crdCatalog: boolean;
  extras: boolean;
}

const ALL_SOURCES: SourceToggles = { core: true, crdCatalog: true, extras: true };

export interface KindEntry {
  kind: string;
  /** `group/version` strings (or bare `version` for the core group), preferred first. */
  apiVersions: string[];
  refs: ResolvedRef[];
}

export interface SchemaIndexOptions {
  sources?: Partial<SourceToggles>;
  /** Overrides the `k8sVersion` baked into the index, e.g. to match a cluster. */
  kubernetesVersion?: string;
  /** Overrides the CRD catalog base URL. */
  crdCatalogUrl?: string;
  /** User overrides, `group/version/Kind` -> schema URL. Highest precedence. */
  userSchemas?: Record<string, string>;
}

/**
 * In-memory lookup from GVK to a fetchable schema reference.
 *
 * Every method is synchronous by design: `requestSchema` in the VSCode contributor API uses its
 * return value directly (a Promise would be pushed into the URI array as an object and break
 * resolution), so nothing in the resolve path may touch the network.
 */
export class SchemaIndex {
  readonly data: SchemaIndexData;
  readonly sources: SourceToggles;
  readonly kubernetesVersion: string;

  private readonly byGvk = new Map<string, ResolvedRef>();
  private readonly byKind = new Map<string, ResolvedRef[]>();
  private readonly clusterScoped: Set<string>;
  private readonly crdBase: string;

  private constructor(data: SchemaIndexData, options: SchemaIndexOptions) {
    this.data = data;
    this.sources = { ...ALL_SOURCES, ...options.sources };
    this.kubernetesVersion = options.kubernetesVersion || data.core.k8sVersion;
    this.crdBase = trimSlash(options.crdCatalogUrl || data.crd.base);
    this.clusterScoped = new Set(data.core.clusterScoped);

    // Insert lowest precedence first; `add` keeps whichever source ranks higher.
    if (this.sources.crdCatalog) this.addCrdEntries();
    if (this.sources.core) this.addCoreEntries();
    if (this.sources.extras) this.addExtraEntries();
    if (options.userSchemas) this.addUserEntries(options.userSchemas);

    for (const refs of this.byKind.values()) {
      refs.sort(
        (a, b) =>
          SOURCE_PRECEDENCE[b.source] - SOURCE_PRECEDENCE[a.source] ||
          compareK8sVersions(a.gvk.version, b.gvk.version) ||
          a.gvk.group.localeCompare(b.gvk.group),
      );
    }
  }

  static load(data: SchemaIndexData, options: SchemaIndexOptions = {}): SchemaIndex {
    if (data.schemaVersion !== 3) {
      throw new Error(`Unsupported index schemaVersion ${data.schemaVersion as number}, expected 3`);
    }
    return new SchemaIndex(data, options);
  }

  /** Rebuild with different options (settings changed) without re-reading the JSON. */
  withOptions(options: SchemaIndexOptions): SchemaIndex {
    return new SchemaIndex(this.data, options);
  }

  /** Synchronous, O(1). Returns undefined rather than fabricating a URL that would 404. */
  lookup(gvk: GVK): ResolvedRef | undefined {
    return this.byGvk.get(lookupKey(gvk));
  }

  /** Every known GVK for a kind name, preferred first. Case-insensitive. */
  lookupByKind(kind: string): ResolvedRef[] {
    return this.byKind.get(kind.toLowerCase()) ?? [];
  }

  /** All known kinds, for `kind:` completion. Sorted alphabetically. */
  allKinds(): KindEntry[] {
    const entries: KindEntry[] = [];
    for (const refs of this.byKind.values()) {
      const first = refs[0];
      if (!first) continue;
      entries.push({
        kind: first.gvk.kind,
        apiVersions: refs.map((r) => apiVersionOf(r.gvk)),
        refs,
      });
    }
    entries.sort((a, b) => a.kind.localeCompare(b.kind));
    return entries;
  }

  isClusterScoped(gvk: GVK): boolean {
    return this.clusterScoped.has(gvk.kind) || this.clusterScoped.has(this.lookup(gvk)?.gvk.kind ?? '');
  }

  get size(): number {
    return this.byGvk.size;
  }

  private add(ref: ResolvedRef): void {
    const key = lookupKey(ref.gvk);
    const existing = this.byGvk.get(key);
    if (existing && SOURCE_PRECEDENCE[existing.source] >= SOURCE_PRECEDENCE[ref.source]) return;

    this.byGvk.set(key, ref);

    const kindKey = ref.gvk.kind.toLowerCase();
    const bucket = this.byKind.get(kindKey);
    if (!bucket) {
      this.byKind.set(kindKey, [ref]);
      return;
    }
    const at = bucket.findIndex((r) => lookupKey(r.gvk) === key);
    if (at === -1) bucket.push(ref);
    else bucket[at] = ref;
  }

  private addCoreEntries(): void {
    const { base, dir, definitionsFile, defs } = this.data.core;
    const url = `${trimSlash(base)}/${dir.replace('{k8sVersion}', this.kubernetesVersion)}/${definitionsFile}`;

    for (const [key, defName] of Object.entries(defs)) {
      const gvk = parseGvkKey(key);
      if (!gvk) continue;
      this.add({
        url,
        pointer: `/definitions/${defName}`,
        source: 'core',
        gvk,
        displayName: displayNameFor(gvk),
      });
    }
  }

  private addCrdEntries(): void {
    for (const [group, kinds] of Object.entries(this.data.crd.groups)) {
      for (const [kindLower, entry] of Object.entries(kinds)) {
        for (const version of entry.v) {
          const gvk: GVK = { group, version, kind: entry.k };
          this.add({
            url: `${this.crdBase}/${group}/${kindLower}_${version.toLowerCase()}.json`,
            source: 'crd',
            gvk,
            displayName: displayNameFor(gvk),
          });
        }
      }
    }
  }

  private addExtraEntries(): void {
    for (const extra of this.data.extras) {
      const gvk = parseGvkKey(extra.gvk);
      if (!gvk) continue;
      if (extra.clusterScoped) this.clusterScoped.add(gvk.kind);
      this.add({
        url: extra.url,
        pointer: extra.pointer,
        source: 'extra',
        gvk,
        displayName: extra.name ?? displayNameFor(gvk),
      });
    }
  }

  private addUserEntries(userSchemas: Record<string, string>): void {
    for (const [key, url] of Object.entries(userSchemas)) {
      const gvk = parseGvkKey(key);
      if (!gvk || !url) continue;
      const hash = url.indexOf('#');
      this.add({
        url: hash === -1 ? url : url.slice(0, hash),
        pointer: hash === -1 ? undefined : url.slice(hash + 1),
        source: 'user',
        gvk,
        displayName: displayNameFor(gvk),
      });
    }
  }
}

/**
 * Index key: `group/version/kind` with the kind **lowercased**.
 *
 * CRDs-catalog filenames are lowercased and the schemas carry no authoritative spelling of the
 * kind, so the CamelCase in the index is a recovered guess. Keying lookups case-insensitively
 * means a bad guess costs a prettier completion label and nothing more — a manifest that says
 * `kind: CiliumBGPPeerConfig` still resolves against an index entry recorded as
 * `Ciliumbgppeerconfig`. The URL is built from the lowercased kind either way.
 */
function lookupKey(gvk: GVK): string {
  return `${gvk.group}/${gvk.version}/${gvk.kind.toLowerCase()}`;
}

export function apiVersionOf(gvk: GVK): string {
  return gvk.group ? `${gvk.group}/${gvk.version}` : gvk.version;
}

/** Full fetch URL including the JSON pointer fragment, for `$ref` and for display. */
export function refUrl(ref: ResolvedRef): string {
  return ref.pointer ? `${ref.url}#${ref.pointer}` : ref.url;
}

function trimSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}
