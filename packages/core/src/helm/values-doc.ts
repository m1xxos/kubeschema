import { isMap, isScalar, isSeq, parseDocument, type Node, type YAMLMap, type YAMLSeq } from 'yaml';

/** What a chart's `values.yaml` says about one key, beyond its type. */
export interface ValuesDoc {
  description?: string;
  /** The value actually written in `values.yaml`, which is the chart's real default. */
  default?: unknown;
  /** An explicit `(type)` override from a helm-docs comment. */
  type?: string;
}

/**
 * Read documentation out of a chart's `values.yaml`.
 *
 * This is where most of the prose comes from, and that is not a fallback position. Of nine widely
 * used charts that ship a `values.schema.json`, only about four put any `description` in it —
 * cilium's 170 KB schema has exactly zero — while the same charts carry hundreds of helm-docs
 * comments. Types come from the schema, sentences come from here.
 *
 * Keys are JSON pointer-ish paths joined with `.`, e.g. `ipam.mode`.
 */
export function readValuesDoc(valuesYaml: string): Map<string, ValuesDoc> {
  const out = new Map<string, ValuesDoc>();

  let doc;
  try {
    doc = parseDocument(valuesYaml, { logLevel: 'silent', keepSourceTokens: false });
  } catch {
    return out;
  }

  if (isMap(doc.contents)) walkMap(doc.contents, [], out, new LineMap(valuesYaml));
  return out;
}

/** Offset → line, for telling a note on the key's own line apart from one above the next key. */
class LineMap {
  private readonly starts: number[] = [0];

  constructor(private readonly text: string) {
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) this.starts.push(i + 1);
  }

  /** True when the rest of the line containing `offset` carries a `#`. */
  hasTrailingHash(offset: number): boolean {
    let low = 0;
    let high = this.starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (this.starts[mid]! <= offset) low = mid;
      else high = mid - 1;
    }

    const end = this.starts[low + 1] ?? this.text.length;
    return this.text.slice(offset, end).includes('#');
  }
}

function walkMap(
  map: YAMLMap,
  path: string[],
  out: Map<string, ValuesDoc>,
  lines: LineMap,
  /** Overrides `map.commentBefore` when the parent already claimed part of it. */
  inheritedOverride?: string,
): void {
  // A comment above the *first* entry of a nested block attaches to the block itself rather than
  // to that entry's key. Missing this loses the first documented key of every section — which in
  // a chart's values file is a large share of them.
  const inherited = inheritedOverride ?? map.commentBefore ?? undefined;

  for (let i = 0; i < map.items.length; i++) {
    const pair = map.items[i]!;
    if (!isScalar(pair.key) || typeof pair.key.value !== 'string') continue;

    const keyPath = [...path, pair.key.value];
    const { above, trailing, forChildren } = splitComments(pair, i === 0 ? inherited : undefined, lines);

    const parsed = above ? parseHelmDocs(above) : undefined;
    if (parsed?.ignored) continue;

    const entry: ValuesDoc = {};
    // A comment above the key is the deliberate one. A note trailing the value is what an author
    // writes when a whole line felt like too much, and it is often the only text a key has at all.
    if (parsed?.description) entry.description = parsed.description;
    else if (trailing) entry.description = trailing;
    if (parsed?.type) entry.type = parsed.type;

    const literal = defaultOf(pair.value as Node | null);
    if (parsed?.defaultText !== undefined) entry.default = parsed.defaultText;
    else if (literal !== undefined) entry.default = literal;

    if (entry.description || entry.type || entry.default !== undefined) {
      out.set(keyPath.join('.'), entry);
    }

    if (isMap(pair.value)) walkMap(pair.value, keyPath, out, lines, forChildren);
  }
}

/**
 * Separate the comment block above a key from a note trailing it on the same line.
 *
 * `key: value # note` puts the note on the value, which is unambiguous. But `key: # note` followed
 * by a nested block puts it in the block's `commentBefore` — the same place a comment written above
 * the block's first child lands. Reading the source line settles which one it is; without that, a
 * note about `sftp` would be attributed to `sftp`'s first field.
 */
function splitComments(
  pair: { key: unknown; value: unknown },
  inherited: string | undefined,
  lines: LineMap,
): { above?: string; trailing?: string; forChildren?: string } {
  const key = pair.key as { commentBefore?: string; range?: [number, number, number] };
  const value = pair.value as { comment?: string; commentBefore?: string } | null;

  const trailing = clean(value?.comment);
  const above = key.commentBefore ?? undefined;

  const attached = value?.commentBefore;
  if (attached && key.range && lines.hasTrailingHash(key.range[1])) {
    // The block's comment opens on the key's own line, so that first line documents the key.
    // Whatever follows was written above the block's first child and still belongs to it — passed
    // down explicitly, because the child walk would otherwise read the whole thing again.
    const [first, ...rest] = attached.split('\n');
    return {
      above: above ?? inherited,
      trailing: trailing ?? clean(first),
      forChildren: rest.join('\n'),
    };
  }

  return { above: above ?? inherited, trailing };
}

/**
 * The note trailing a value, reduced to the one line it is.
 *
 * Only the first line, because a trailing comment is by nature a single remark — but the parser
 * hands over everything that followed the value, and what follows is often a commented-out example
 * block. Keeping the rest turned `extraObjects: []` into thirty lines of YAML posing as a sentence.
 */
function clean(comment: string | undefined): string | undefined {
  const first = comment?.split('\n')[0]?.replace(/^#*\s?/, '').trim();
  if (!first || RULE.test(first)) return undefined;

  // A list item opening a commented-out example. Narrower than the block heuristic on purpose: a
  // remark really can read "Note: only for OpenShift", and that is worth keeping.
  if (/^-\s+\S/.test(first)) return undefined;

  return first;
}

interface HelmDocsComment {
  description?: string;
  type?: string;
  /** `@default -- …`, which overrides the literal value for display purposes. */
  defaultText?: string;
  ignored?: boolean;
}

/**
 * Parse one comment block.
 *
 * Two conventions are recognised, in order of precision. helm-docs marks a real doc comment with
 * `# --`, optionally with a `(type)` override, an `@default --` override, or `@ignored`. Charts
 * that never adopted helm-docs — kube-prometheus-stack and minio among them — still write plain
 * `#`/`##` blocks above their keys, and those are worth showing rather than nothing.
 *
 * `@schema` blocks (cilium's schema-generation annotations) are dropped: they are YAML aimed at a
 * generator, not prose aimed at a person.
 */
function parseHelmDocs(raw: string): HelmDocsComment {
  const lines = raw.split('\n').map((line) => line.replace(/^#*\s?/, '').trimEnd());

  const kept: string[] = [];
  let inSchemaBlock = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '@schema') {
      inSchemaBlock = !inSchemaBlock;
      continue;
    }
    // A rule drawn to separate sections — `# ---` above a group of keys — is punctuation, not
    // prose. Three characters, not two, so helm-docs' own `--` marker survives.
    if (RULE.test(trimmed)) continue;
    if (!inSchemaBlock) kept.push(line);
  }

  const result: HelmDocsComment = {};
  const prose: string[] = [];

  // A `--` marker means the author told us where the documentation starts, so everything above it
  // — cross-references, section rules, leftover notes — is not it. Without a marker the whole
  // block is the best available answer.
  const markerAt = kept.findIndex((line) => /^--(\s|$)/.test(line.trim()));
  let collecting = markerAt === -1;

  for (let i = 0; i < kept.length; i++) {
    const trimmed = kept[i]!.trim();

    if (trimmed === '@ignored' || trimmed === '@ignore') return { ignored: true };

    if (i === markerAt) {
      collecting = true;
      let text = trimmed.replace(/^--\s?/, '');
      const typed = /^\(([^)]+)\)\s*(.*)$/.exec(text);
      if (typed) {
        result.type = typed[1];
        text = typed[2]!;
      }
      if (text) prose.push(text);
      continue;
    }

    const defaultOverride = /^@default\s+--\s*(.*)$/.exec(trimmed);
    if (defaultOverride) {
      result.defaultText = defaultOverride[1];
      collecting = false;
      continue;
    }

    // Any other annotation ends the prose run rather than being shown as prose.
    if (trimmed.startsWith('@')) {
      collecting = false;
      continue;
    }

    if (!collecting || !trimmed) continue;

    // A worked example under the sentence — `# -- Array of extra manifests` followed by thirty
    // lines of YAML — is documentation for a reader with time, not for a popup. The sentence has
    // already been captured by the time the example starts, so stopping here costs nothing.
    if (prose.length > 0 && CONFIG_LINE.test(kept[i]!)) break;

    prose.push(trimmed);
  }

  const text = prose.join(' ').trim();

  // Without a marker the block was only a guess at documentation, and charts routinely park a
  // commented-out example above a key — twenty lines of YAML that say nothing a reader wants in a
  // completion popup. An author who wrote `# --` gets taken at their word regardless.
  if (markerAt === -1 && looksLikeConfig(kept)) return result;

  if (text && !/^[-=*_\s]+$/.test(text)) result.description = text;

  return result;
}

/** A horizontal rule: `---`, `===`, `***`, `___`. */
const RULE = /^[-=*_]{3,}$/;

/** `key:`, `key: value` or `- item` — the shape of configuration rather than of a sentence. */
const CONFIG_LINE = /^\s*-?\s*[\w.\/-]+:(\s|$)|^\s*-\s+\S/;

/**
 * Whether a comment block is commented-out configuration.
 *
 * Judged by proportion rather than by any single line, because prose does contain colons —
 * "Note: this is required" should not disqualify a paragraph. Two lines is the floor, so a
 * one-line aside is never mistaken for a config dump.
 */
function looksLikeConfig(lines: string[]): boolean {
  const meaningful = lines.filter((line) => line.trim() !== '');
  if (meaningful.length < 2) return false;

  const configLines = meaningful.filter((line) => CONFIG_LINE.test(line)).length;
  return configLines >= 2 && configLines * 2 >= meaningful.length;
}

/** The literal default written in `values.yaml`, kept as JSON-compatible data. */
function defaultOf(node: Node | null): unknown {
  if (node == null) return undefined;
  if (isScalar(node)) return node.value ?? undefined;
  if (isSeq(node)) return node.items.length === 0 ? [] : undefined;
  if (isMap(node)) return node.items.length === 0 ? {} : undefined;
  return undefined;
}

/**
 * Infer a JSON Schema shape from the values themselves.
 *
 * The only option when a chart ships no `values.schema.json`, which is roughly half of them —
 * argo-cd, ingress-nginx, kube-prometheus-stack and longhorn all fall here. A default value is a
 * weaker signal than a declared type, so `null` defaults deliberately produce no constraint at all
 * rather than a wrong one.
 */
export function inferValuesShape(valuesYaml: string): Record<string, unknown> {
  let doc;
  try {
    doc = parseDocument(valuesYaml, { logLevel: 'silent', keepSourceTokens: false });
  } catch {
    return {};
  }

  return isMap(doc.contents) ? (shapeOfMap(doc.contents, 0) as Record<string, unknown>) : {};
}

function shapeOfMap(map: YAMLMap, depth: number): unknown {
  const properties: Record<string, unknown> = {};

  for (const pair of map.items) {
    if (!isScalar(pair.key) || typeof pair.key.value !== 'string') continue;
    const shape = shapeOf(pair.value as Node | null, depth + 1);
    if (shape) properties[pair.key.value] = shape;
  }

  return { type: 'object', properties };
}

function shapeOf(node: Node | null, depth: number): unknown {
  if (node == null || depth > 20) return { };

  if (isMap(node)) return shapeOfMap(node, depth);

  if (isSeq(node)) {
    const first = (node as YAMLSeq).items[0];
    const items = first == null ? undefined : shapeOf(first as Node, depth + 1);
    return items ? { type: 'array', items } : { type: 'array' };
  }

  if (isScalar(node)) {
    const value = node.value;
    if (value === null) return {};
    if (typeof value === 'boolean') return { type: 'boolean' };
    if (typeof value === 'number') return { type: Number.isInteger(value) ? 'integer' : 'number' };
    if (typeof value === 'string') return { type: 'string' };
  }

  return {};
}
