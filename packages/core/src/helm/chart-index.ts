import { isMap, isSeq, parseAllDocuments, type Document } from 'yaml';

import type { ChartLocation, SourceRef, ValuesSite } from './chart.js';
import { documentValues } from './chart-ref.js';

interface SourceRecord {
  kind: string;
  name: string;
  namespace: string;
  url: string;
  /** `spec.type` on a HelmRepository: `oci` turns it into a registry rather than an index. */
  repoType?: string;
  /** `spec.ref` on OCIRepository/GitRepository. */
  tag?: string;
  semver?: string;
  branch?: string;
}

interface ReleaseRecord {
  uri: string;
  namespace?: string;
  site: ValuesSite;
  /** Names given in `spec.valuesFrom[].name` — the link to generated ConfigMaps. */
  valuesFrom: string[];
}

interface GeneratorRecord {
  /** Generated ConfigMap/Secret name, before kustomize appends its content hash. */
  name: string;
  /** URIs of the files whose contents become the generated keys. */
  sourceUris: string[];
}

/**
 * Everything the workspace knows about where charts live.
 *
 * This exists because `SchemaResolver.resolveFile` is synchronous and single-file, while
 * `sourceRef: {kind: HelmRepository, name: cilium}` only means something once some *other* file
 * has been read. So the crawl happens ahead of time and asynchronously, and the answer is
 * available synchronously — the same split `SchemaIndex` already uses for schemas.
 */
export class ChartIndex {
  private readonly sources = new Map<string, SourceRecord[]>();
  private readonly releases = new Map<string, ReleaseRecord[]>();
  private readonly generators = new Map<string, GeneratorRecord[]>();
  /** Bumped on every mutation so callers can tell whether a cached answer is still current. */
  private revision = 0;

  get version(): number {
    return this.revision;
  }

  get size(): number {
    let total = 0;
    for (const list of this.sources.values()) total += list.length;
    return total;
  }

  /**
   * Index one file. Safe to call repeatedly for the same URI — the previous contribution is
   * dropped first, so an edit that deletes a HelmRepository really does remove it.
   */
  addFile(uri: string, text: string): void {
    this.removeFile(uri);

    if (!looksRelevant(text)) return;

    let parsed;
    try {
      parsed = parseAllDocuments(text, { logLevel: 'silent', keepSourceTokens: false });
    } catch {
      return;
    }

    const sources: SourceRecord[] = [];
    const generators: GeneratorRecord[] = [];
    const releases: ReleaseRecord[] = [];

    for (let index = 0; index < parsed.length; index++) {
      const doc = parsed[index]!;
      if (!isMap(doc.contents)) continue;

      const source = sourceRecordOf(doc);
      if (source) sources.push(source);

      generators.push(...generatorRecordsOf(doc, uri));

      const values = documentValues(doc, index);
      if (values) {
        for (const site of values.sites) {
          releases.push({ uri, namespace: values.namespace, site, valuesFrom: values.valuesFrom });
        }
      }
    }

    if (sources.length > 0) this.sources.set(uri, sources);
    if (releases.length > 0) this.releases.set(uri, releases);
    if (generators.length > 0) this.generators.set(uri, generators);
    this.revision++;
  }

  removeFile(uri: string): void {
    const had = this.sources.delete(uri) || this.releases.delete(uri) || this.generators.delete(uri);
    if (had) this.revision++;
  }

  clear(): void {
    this.sources.clear();
    this.releases.clear();
    this.generators.clear();
    this.revision++;
  }

  /** Turn a document's `sourceRef` into a fetchable location. */
  resolve(site: ValuesSite, namespace?: string): ChartLocation | undefined {
    if (site.location) return site.location;
    if (!site.pending) return undefined;

    const source = this.findSource(site.pending.sourceRef, namespace);
    if (!source) return undefined;

    return locationFrom(source, site.pending.chart, site.pending.version);
  }

  /**
   * Which chart a bare values file belongs to.
   *
   * Nothing inside `traefik-values.yaml` says "traefik" — the link runs through kustomize
   * (`configMapGenerator` turns the file into a ConfigMap) and then through the HelmRelease that
   * names that ConfigMap in `valuesFrom`. Both hops live in other files, which is exactly why this
   * has to be an index rather than a per-file inference.
   */
  resolveValuesFile(uri: string): ChartLocation | undefined {
    const generated = this.generatedNamesFor(uri);
    if (generated.size === 0) return undefined;

    for (const releases of this.releases.values()) {
      for (const release of releases) {
        if (!release.valuesFrom.some((name) => generated.has(name))) continue;

        const location = this.resolve(release.site, release.namespace);
        if (location) return location;
      }
    }
    return undefined;
  }

  private generatedNamesFor(uri: string): Set<string> {
    const names = new Set<string>();
    for (const records of this.generators.values()) {
      for (const record of records) {
        if (record.sourceUris.includes(uri)) names.add(record.name);
      }
    }
    return names;
  }

  /**
   * Namespace matching, most specific first.
   *
   * The unqualified fallback is load-bearing rather than sloppy: `sourceRef.namespace` is omitted
   * in releases that get templated into a per-cluster namespace, and kustomize's `namespace:`
   * directive rewrites a repository's namespace without touching the file it is declared in — so
   * in both directions the namespaces in the source text legitimately fail to line up. It only
   * fires when the candidates agree on a URL, so an ambiguous name still resolves to nothing.
   */
  private findSource(ref: SourceRef, releaseNamespace?: string): SourceRecord | undefined {
    const candidates: SourceRecord[] = [];
    for (const records of this.sources.values()) {
      for (const record of records) {
        if (record.kind === ref.kind && record.name === ref.name) candidates.push(record);
      }
    }
    if (candidates.length === 0) return undefined;

    for (const namespace of [ref.namespace, releaseNamespace]) {
      if (!namespace) continue;
      const exact = candidates.find((record) => record.namespace === namespace);
      if (exact) return exact;
    }

    const urls = new Set(candidates.map((record) => record.url));
    return urls.size === 1 ? candidates[0] : undefined;
  }
}

/** Cheap gate so most of a workspace is never parsed. */
function looksRelevant(text: string): boolean {
  return (
    text.includes('source.toolkit.fluxcd.io') ||
    text.includes('configMapGenerator') ||
    text.includes('secretGenerator') ||
    text.includes('HelmRelease') ||
    text.includes('argoproj.io')
  );
}

function sourceRecordOf(doc: Document.Parsed): SourceRecord | undefined {
  const apiVersion = str(doc.get('apiVersion'));
  const kind = str(doc.get('kind'));
  if (!apiVersion?.startsWith('source.toolkit.fluxcd.io/') || !kind) return undefined;
  if (kind !== 'HelmRepository' && kind !== 'OCIRepository' && kind !== 'GitRepository') {
    return undefined;
  }

  const name = str(doc.getIn(['metadata', 'name']));
  const url = str(doc.getIn(['spec', 'url']));
  if (!name || !url) return undefined;

  return {
    kind,
    name,
    namespace: str(doc.getIn(['metadata', 'namespace'])) ?? '',
    url,
    repoType: str(doc.getIn(['spec', 'type'])),
    tag: str(doc.getIn(['spec', 'ref', 'tag'])),
    semver: str(doc.getIn(['spec', 'ref', 'semver'])),
    branch: str(doc.getIn(['spec', 'ref', 'branch'])),
  };
}

/**
 * `configMapGenerator[].files: ["values.yaml=traefik-values.yaml"]`.
 *
 * Both spellings are accepted — a bare `file.yaml` and the `key=file.yaml` rename form — because
 * only the right-hand side names a file on disk.
 */
function generatorRecordsOf(doc: Document.Parsed, uri: string): GeneratorRecord[] {
  const records: GeneratorRecord[] = [];

  for (const key of ['configMapGenerator', 'secretGenerator']) {
    const generators = doc.get(key);
    if (!isSeq(generators)) continue;

    for (const entry of generators.items) {
      if (!isMap(entry)) continue;

      const name = str(entry.get('name'));
      const files = entry.get('files');
      if (!name || !isSeq(files)) continue;

      const sourceUris: string[] = [];
      for (const item of files.items) {
        const spec = str(isMap(item) ? undefined : (item as { value?: unknown })?.value ?? item);
        if (!spec) continue;

        const eq = spec.indexOf('=');
        sourceUris.push(siblingUri(uri, eq === -1 ? spec : spec.slice(eq + 1)));
      }

      if (sourceUris.length > 0) records.push({ name, sourceUris });
    }
  }

  return records;
}

function locationFrom(
  source: SourceRecord,
  chart: string | undefined,
  version: string | undefined,
): ChartLocation | undefined {
  if (source.kind === 'OCIRepository') {
    return { type: 'oci', ref: source.url, version: version ?? source.tag ?? source.semver };
  }

  if (source.kind === 'GitRepository') {
    if (!chart) return undefined;
    return { type: 'git', url: source.url, ref: source.tag ?? source.branch, path: chart };
  }

  if (!chart) return undefined;

  // A HelmRepository with `type: oci` is a registry, not an index — the chart name is a path
  // segment under the URL rather than a key to look up.
  if (source.repoType === 'oci') {
    return { type: 'oci', ref: `${source.url.replace(/\/+$/, '')}/${chart}`, version };
  }
  return { type: 'http', repoUrl: source.url, chart, version };
}

/** Resolve `name` against the directory of `uri`, both being `file:`-style URIs. */
function siblingUri(uri: string, name: string): string {
  const slash = uri.lastIndexOf('/');
  const dir = slash === -1 ? uri : uri.slice(0, slash);
  return `${dir}/${name.replace(/^\.\//, '')}`;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}
