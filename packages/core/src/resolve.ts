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

    const resolutions: DocResolution[] = docs.map((doc) => {
      if (doc.isEmpty) return { doc, reason: 'empty' as const };
      if (isTemplate(doc)) return { doc, reason: 'go-template' as const };
      if (!doc.gvk) return { doc, reason: 'no-gvk' as const };

      const ref = this.options.index.lookup(doc.gvk);
      return ref ? { doc, ref } : { doc, reason: 'unknown-gvk' as const };
    });

    const anyResource = resolutions.some((r) => r.ref || r.reason === 'unknown-gvk');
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

  /** Answers `custom/schema/content`. Memory only — never throws, never blocks. */
  contentFor(contentUri: string): string {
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
  const schemaSequence = resolutions.map((r) =>
    r.ref
      ? {
          title: r.ref.displayName,
          name: r.ref.displayName,
          // `url` has to be set explicitly. When another extension also contributes a schema — the
          // Kubernetes extension does, once it has a cluster — the language server combines them
          // into one `allOf`, and the code lens above the document is built by walking that and
          // collecting each branch's `url`. A branch without one contributes no lens, which is why
          // the label vanished on a machine with both extensions while a `$schema` modeline (which
          // never goes through this path) still worked.
          url: r.ref.url,
          $ref: refUrl(r.ref),
        }
      : true,
  );

  // Both keys, on both levels, because two different consumers read two different things:
  // the status bar answers `yaml/get/jsonSchema`, which reports only `title`, while the code lens
  // calls getSchemaTitle, which prefers `name`. And the code lens sees the wrapper while
  // validation sees the sequence entry, so labelling only one of them leaves the other showing a
  // raw `kubeschema://` URI.
  const label = nameFor(resolutions);
  return JSON.stringify({ title: label, name: label, schemaSequence });
}

function nameFor(resolutions: DocResolution[]): string {
  const names = resolutions.filter((r) => r.ref).map((r) => r.ref!.displayName);
  if (names.length === 0) return 'Kubernetes';

  const unique = [...new Set(names)];
  if (unique.length === 1) return names.length === 1 ? unique[0]! : `${unique[0]!} ×${names.length}`;
  return unique.join(', ');
}

function slugFor(resolutions: DocResolution[]): string {
  const kinds = [...new Set(resolutions.filter((r) => r.ref).map((r) => r.ref!.gvk.kind))];
  if (kinds.length === 0) return 'kubernetes';
  return kinds.length === 1 ? kinds[0]! : `${kinds.length}-kinds`;
}

/**
 * Identifies the *shape* of the file — which kinds sit in which slots — not its text.
 *
 * The content URI embeds this, so it stays stable while the user edits a resource body (keeping
 * the server's internal schema maps from growing without bound) but changes the moment a `kind:`
 * is added or edited, which is what forces a re-resolve.
 */
function signatureOf(resolutions: DocResolution[]): string {
  const parts = resolutions.map((r) => (r.ref ? refUrl(r.ref) : `!${r.reason ?? 'none'}`));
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
