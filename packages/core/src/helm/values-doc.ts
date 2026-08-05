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

  if (isMap(doc.contents)) walkMap(doc.contents, [], out);
  return out;
}

function walkMap(map: YAMLMap, path: string[], out: Map<string, ValuesDoc>): void {
  // A comment above the *first* entry of a nested block attaches to the block itself rather than
  // to that entry's key. Missing this loses the first documented key of every section — which in
  // a chart's values file is a large share of them.
  const inherited = map.commentBefore ?? undefined;

  for (let i = 0; i < map.items.length; i++) {
    const pair = map.items[i]!;
    if (!isScalar(pair.key) || typeof pair.key.value !== 'string') continue;

    const keyPath = [...path, pair.key.value];
    const raw = pair.key.commentBefore ?? (i === 0 ? inherited : undefined);

    const parsed = raw ? parseHelmDocs(raw) : undefined;
    if (parsed?.ignored) continue;

    const entry: ValuesDoc = {};
    if (parsed?.description) entry.description = parsed.description;
    if (parsed?.type) entry.type = parsed.type;

    const literal = defaultOf(pair.value as Node | null);
    if (parsed?.defaultText !== undefined) entry.default = parsed.defaultText;
    else if (literal !== undefined) entry.default = literal;

    if (entry.description || entry.type || entry.default !== undefined) {
      out.set(keyPath.join('.'), entry);
    }

    if (isMap(pair.value)) walkMap(pair.value, keyPath, out);
  }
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

    if (collecting && trimmed) prose.push(trimmed);
  }

  const text = prose.join(' ').trim();
  if (text && !/^[-=*_\s]+$/.test(text)) result.description = text;

  return result;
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
