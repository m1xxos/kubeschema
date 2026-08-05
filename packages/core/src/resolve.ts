import type { ChartBinding, ChartValuesProvider } from './helm/values-provider.js';
import { Lru } from './lru.js';
import { scanDocumentsAccurate, scanDocumentsFast } from './parse.js';
import { refUrl, type SchemaIndex } from './schema-index.js';
import type { DocInfo, ResolvedRef, UnresolvedReason } from './types.js';

/** URI scheme we register with the YAML language server. */
export const SCHEME = 'kubeschema';

export interface DocResolution {
  doc: DocInfo;
  ref?: ResolvedRef;
  reason?: UnresolvedReason;
  /** The Helm chart whose values this document holds, when it holds any. */
  chart?: ChartBinding;
}

export interface FileResolution {
  /** The document this was computed for. */
  uri: string;
  /** The `kubeschema:` URI handed to the language server; look up {@link payload} with it. */
  contentUri: string;
  docs: DocResolution[];
  /** Pre-serialized schema content. Returned verbatim from `custom/schema/content`. */
  payload: string;
  /** Hash of the GVK tuple list — {@link contentUri} changes only when this does. */
  signature: string;
}

export interface ResolverOptions {
  index: SchemaIndex;
  /** Paths the user excluded. Called with the document URI. */
  ignore?: (uri: string) => boolean;
  /** Skip documents that are Go/Helm templates rather than YAML. Defaults to true. */
  skipGoTemplates?: boolean;
  /** Cap on the `contentUri` -> payload cache. Defaults to 256. */
  cacheSize?: number;
  /** Supplies schemas for Helm chart values. Absent means the feature is off. */
  charts?: ChartValuesProvider;
}

/**
 * Turns a YAML buffer into the schema payload the language server wants.
 *
 * `resolveFile` is synchronous on purpose. The VSCode contributor API uses the return value of
 * `requestSchema` directly — a Promise would be pushed into the schema URI array as an object and
 * silently break resolution — and the language server calls it on every validation, completion and
 * hover, so it must not touch the network or the disk.
 */
export class SchemaResolver {
  private readonly payloads: Lru<string, string>;
  private readonly latest = new Map<string, FileResolution>();
  /** Content hash -> indices of sub-documents that failed to parse. */
  private readonly templateVerdicts: Lru<string, Set<number>>;
  private options: ResolverOptions;

  constructor(options: ResolverOptions) {
    this.options = options;
    this.payloads = new Lru(options.cacheSize ?? 256);
    this.templateVerdicts = new Lru(64);
  }

  get index(): SchemaIndex {
    return this.options.index;
  }

  /**
   * Swap in new options after a settings change. Cached payloads are dropped because a different
   * index or ignore list can produce different schemas for the same file.
   */
  reconfigure(options: Partial<ResolverOptions>): void {
    this.options = { ...this.options, ...options };
    this.clear();
  }

  /**
   * Returns null when nothing in the file is a Kubernetes document, so plain YAML falls through
   * to the user's own `yaml.schemas`. When a document *is* a resource we cannot resolve, the
   * payload still comes back with a permissive `true` for it — that keeps the language server
   * from falling back to its own CRD guesswork, which 404s on unknown groups.
   */
  resolveFile(uri: string, text: string): FileResolution | null {
    if (this.options.ignore?.(uri)) return null;

    const skipGoTemplates = this.options.skipGoTemplates ?? true;
    const { docs } = scanDocumentsFast(text);
    const isTemplate = this.templateDetector(text, skipGoTemplates);

    const charts = this.chartBindings(uri, text);

    const resolutions: DocResolution[] = docs.map((doc) => {
      const chart = charts.get(doc.index);

      if (doc.isEmpty) return { doc, reason: 'empty' as const };
      if (isTemplate(doc)) return { doc, reason: 'go-template' as const };
      if (!doc.gvk) return chart ? { doc, chart } : { doc, reason: 'no-gvk' as const };

      const ref = this.options.index.lookup(doc.gvk);
      return ref ? { doc, ref, chart } : { doc, chart, reason: 'unknown-gvk' as const };
    });

    // A bare values file is not a Kubernetes resource at all, so without a chart binding there is
    // nothing here for us and the file falls through to the user's own `yaml.schemas`.
    const anyResource = resolutions.some((r) => r.ref || r.chart || r.reason === 'unknown-gvk');
    if (!anyResource) return null;

    const signature = signatureOf(resolutions);
    // The last path segment is what `getSchemaTitle` falls back to, so it is a readable slug
    // rather than the signature — the signature earlier in the path is what makes the URI change.
    const contentUri = `${SCHEME}://resolved/${encodeUri(uri)}/${signature}/${slugFor(resolutions)}.json`;
    const payload = buildPayload(resolutions);

    this.payloads.set(contentUri, payload);

    const resolution: FileResolution = { uri, contentUri, docs: resolutions, payload, signature };
    this.latest.set(uri, resolution);
    return resolution;
  }

  /**
   * Decides which documents are Go/Helm templates rather than YAML.
   *
   * Containing `{{` is not the test. external-secrets puts Go template expressions inside quoted
   * values — `'{{ index . "ca.crt" | toString }}'` — as a supported feature, and treating that as
   * a template silently strips the schema from real resources (17 of them in one homelab repo).
   * The accurate scanner decides by looking at where the braces sit in the parsed document.
   *
   * That parse only runs for texts containing `{{` in the first place, and the verdict is cached
   * by content, so the common case never pays for it.
   */
  private templateDetector(text: string, enabled: boolean): (doc: DocInfo) => boolean {
    if (!enabled || !text.includes('{{')) return () => false;

    const key = hash(text);
    let templated = this.templateVerdicts.get(key);

    if (!templated) {
      templated = new Set<number>();
      for (const doc of scanDocumentsAccurate(text).docs) {
        if (doc.templated) templated.add(doc.index);
      }
      this.templateVerdicts.set(key, templated);
    }

    return (doc) => doc.hasBraces && templated!.has(doc.index);
  }

  /**
   * Which chart each sub-document configures, keyed by document index.
   *
   * Runs on the hot path, so it is gated on the provider existing at all and is itself cached by
   * content inside the provider.
   */
  private chartBindings(uri: string, text: string): Map<number, ChartBinding> {
    const bindings = new Map<number, ChartBinding>();
    if (!this.options.charts) return bindings;

    for (const binding of this.options.charts.bindings(uri, text)) {
      // One schema applies per sub-document, so a document with two chart sites — a multi-source
      // ArgoCD Application — can only be given the first.
      if (!bindings.has(binding.docIndex)) bindings.set(binding.docIndex, binding);
    }
    return bindings;
  }

  /**
   * Answers `custom/schema/content`.
   *
   * Payloads are memory-only and instant. Chart values are the one exception: they may need a
   * download, which is legitimate here because this callback is awaited, unlike `resolveFile`.
   */
  contentFor(contentUri: string): string | Promise<string> {
    if (this.options.charts?.handles(contentUri)) return this.options.charts.content(contentUri);
    return this.payloads.get(contentUri) ?? PERMISSIVE_PAYLOAD;
  }

  /** Most recent resolution for a document, for status bars and diagnostics reporting. */
  lastResolution(uri: string): FileResolution | undefined {
    return this.latest.get(uri);
  }

  forget(uri: string): void {
    this.latest.delete(uri);
  }

  clear(): void {
    this.payloads.clear();
    this.latest.clear();
    this.templateVerdicts.clear();
  }
}

const PERMISSIVE_PAYLOAD = JSON.stringify({ schemaSequence: [true] });

/**
 * `{ schemaSequence: [...] }`, one entry per `---` section.
 *
 * The language server picks `schemaSequence[currentDocIndex]` per sub-document, which is the only
 * way to give a multi-document file more than one schema. Entries are `$ref`s rather than inlined
 * schemas: the payload is rebuilt on every request, so it has to stay small, and the referenced
 * documents get cached by the server's own `$ref` resolution.
 *
 * Each entry carries a `name`, and it has to live on the entry rather than on the wrapper.
 * `getSchemaTitle` reads `name` off whichever schema ends up applied, and by then the wrapper has
 * been discarded — without this the code lens above the document reads `helmrelease_v2.json`.
 * `$ref` resolution merges the target's properties in only where the entry has none, so the name
 * survives.
 */
function buildPayload(resolutions: DocResolution[]): string {
  const schemaSequence = resolutions.map((r) => entryFor(r));

  // Both keys, on both levels, because two different consumers read two different things:
  // the status bar answers `yaml/get/jsonSchema`, which reports only `title`, while the code lens
  // calls getSchemaTitle, which prefers `name`. And the code lens sees the wrapper while
  // validation sees the sequence entry, so labelling only one of them leaves the other showing a
  // raw `kubeschema://` URI.
  const label = nameFor(resolutions);
  return JSON.stringify({ title: label, name: label, schemaSequence });
}

/**
 * One `schemaSequence` slot.
 *
 * `url` has to be set explicitly. When another extension also contributes a schema — the
 * Kubernetes extension does, once it has a cluster — the language server combines them into one
 * `allOf`, and the code lens above the document is built by walking that and collecting each
 * branch's `url`. A branch without one contributes no lens, which is why the label vanished on a
 * machine with both extensions while a `$schema` modeline (which never goes through this path)
 * still worked.
 *
 * Chart values arrive as a second `allOf` branch rather than as sibling properties: `$ref`
 * resolution merges the target in only where the entry has none of its own, so a sibling
 * `properties` would be shadowed by the CRD's. They stay a `$ref` to a separate document because
 * this payload is rebuilt on every request and a serialized chart schema is tens of kilobytes.
 */
function entryFor(resolution: DocResolution): unknown {
  const { ref, chart } = resolution;

  if (!ref) return chart ? { name: chart.label, title: chart.label, $ref: chart.contentUri } : true;

  const label = chart ? `${ref.displayName} (${chart.label})` : ref.displayName;
  const base = { title: label, name: label, url: ref.url };

  return chart
    ? { ...base, allOf: [{ $ref: refUrl(ref) }, { $ref: chart.contentUri }] }
    : { ...base, $ref: refUrl(ref) };
}

function nameFor(resolutions: DocResolution[]): string {
  const names = resolutions.map((r) =>
    r.ref ? (r.chart ? `${r.ref.displayName} (${r.chart.label})` : r.ref.displayName) : r.chart?.label,
  ).filter((name): name is string => name !== undefined);
  if (names.length === 0) return 'Kubernetes';

  const unique = [...new Set(names)];
  if (unique.length === 1) return names.length === 1 ? unique[0]! : `${unique[0]!} ×${names.length}`;
  return unique.join(', ');
}

function slugFor(resolutions: DocResolution[]): string {
  const kinds = [...new Set(resolutions.filter((r) => r.ref).map((r) => r.ref!.gvk.kind))];
  if (kinds.length === 1) return kinds[0]!;
  if (kinds.length > 1) return `${kinds.length}-kinds`;

  // A values file has no kind, so the chart name is the only readable thing to call it.
  const chart = resolutions.find((r) => r.chart)?.chart;
  return chart ? chart.label.split(' ')[0]! : 'kubernetes';
}

/**
 * Identifies the *shape* of the file — which kinds sit in which slots — not its text.
 *
 * The content URI embeds this, so it stays stable while the user edits a resource body (keeping
 * the server's internal schema maps from growing without bound) but changes the moment a `kind:`
 * is added or edited, which is what forces a re-resolve.
 */
function signatureOf(resolutions: DocResolution[]): string {
  const parts = resolutions.map((r) => {
    const schema = r.ref ? refUrl(r.ref) : `!${r.reason ?? 'none'}`;
    // The chart belongs in the signature: changing `version: 1.18.6` to `1.19.5` leaves every GVK
    // untouched, and without this the language server would keep serving the old chart's schema
    // from the URI it already cached.
    return r.chart ? `${schema}+${r.chart.contentUri}` : schema;
  });
  return hash(parts.join('|'));
}

/** FNV-1a. Not cryptographic — this only needs to be stable and cheap. */
function hash(input: string): string {
  let value = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    value ^= input.charCodeAt(i);
    value = Math.imul(value, 0x01000193);
  }
  return (value >>> 0).toString(36);
}

/** Keeps the document URI readable inside the content URI without breaking URI parsing. */
function encodeUri(uri: string): string {
  return encodeURIComponent(uri).replace(/%/g, '~');
}
