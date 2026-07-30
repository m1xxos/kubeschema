import { apiVersionOf } from '../schema-index.js';
import type { GVK } from '../types.js';
import {
  deref,
  isFreeForm,
  itemSchema,
  typeOf,
  type JsonSchema,
} from './schema.js';
import { DEFAULT_STYLE, SnippetBuilder, type TemplateStyle } from './snippet.js';

export interface GenerateOptions {
  gvk: GVK;
  /** The resource's JSON schema. Omit for a header-only skeleton. */
  schema?: JsonSchema;
  style?: TemplateStyle;
  /** How deep to walk nested objects. */
  maxDepth?: number;
  /** Include optional properties, not just `required` ones. */
  includeOptional?: boolean;
  /** Cluster-scoped resources get no `metadata.namespace`. */
  clusterScoped?: boolean;
  /** Stop emitting past this many lines. */
  maxLines?: number;
}

export interface GeneratedTemplate {
  snippet: string;
  /** Shown as the completion item label. */
  label: string;
  /** Shown next to the label. */
  detail: string;
}

/**
 * Example values for patterns worth spelling out, since a raw regex is useless as a placeholder.
 * The duration one is Flux's, and covers HelmRelease/Kustomization `interval`.
 */
const PATTERN_EXAMPLES: Array<[RegExp, string]> = [
  [/ms\|s\|m\|h/, '20m0s'],
  [/^\^\(\[0-9\]\+\(\\\.\[0-9\]\+\)\?\(ms\|s\|m\|h\)\)\+\$$/, '20m0s'],
  [/\[a-z0-9\]\(\[-a-z0-9\]\*\[a-z0-9\]\)\?/, 'name'],
];

/** Top-level keys we always emit ourselves, in this order, before anything from the schema. */
const HEADER_KEYS = new Set(['apiVersion', 'kind', 'metadata', 'status']);

/**
 * Build an insertable skeleton for a resource.
 *
 * The header is always synthesized: catalog schemas describe `apiVersion` and `kind` only as
 * free-form strings, and they are the two fields we already know for certain. Everything below it
 * comes from the schema's `required` sets, which is where CRD schemas are genuinely rich — a
 * HelmRelease has 23 nested `required` arrays even though its top level has none.
 */
export function generateTemplate(options: GenerateOptions): GeneratedTemplate {
  const style = options.style ?? DEFAULT_STYLE;
  const maxDepth = options.maxDepth ?? 3;
  const maxLines = options.maxLines ?? 40;
  const builder = new SnippetBuilder(style);
  const root = options.schema ?? {};

  builder.keyValue(0, 'apiVersion', apiVersionOf(options.gvk));
  builder.keyValue(0, 'kind', options.gvk.kind);
  builder.key(0, 'metadata');
  builder.keyValue(1, 'name', builder.placeholder(kebab(options.gvk.kind)));
  if (!options.clusterScoped) {
    builder.keyValue(1, 'namespace', builder.placeholder('default'));
  }

  if (options.schema) {
    const required = new Set(root.required ?? []);
    const properties = root.properties ?? {};

    for (const key of orderKeys(Object.keys(properties))) {
      if (HEADER_KEYS.has(key)) continue;
      if (!options.includeOptional && !required.has(key) && key !== 'spec') continue;
      if (builder.lineCount >= maxLines) break;

      const child = deref(properties[key], root);
      if (child) emitProperty(builder, child, root, key, 0, maxDepth, maxLines, options.includeOptional ?? false);
    }
  }

  return {
    snippet: builder.build(),
    label: options.gvk.kind,
    detail: apiVersionOf(options.gvk),
  };
}

function emitProperty(
  builder: SnippetBuilder,
  schema: JsonSchema,
  root: JsonSchema,
  key: string,
  depth: number,
  maxDepth: number,
  maxLines: number,
  includeOptional: boolean,
): void {
  const type = typeOf(schema);

  if (type === 'object' && !isFreeForm(schema) && depth < maxDepth) {
    const children = childKeys(schema, includeOptional);
    if (children.length === 0) {
      builder.keyValue(depth, key, '{}');
      return;
    }

    builder.key(depth, key);
    for (const child of children) {
      if (builder.lineCount >= maxLines) return;
      const resolved = deref(schema.properties?.[child], root);
      if (resolved) {
        emitProperty(builder, resolved, root, child, depth + 1, maxDepth, maxLines, includeOptional);
      }
    }
    return;
  }

  if (type === 'array') {
    emitArray(builder, schema, root, key, depth, maxDepth, maxLines, includeOptional);
    return;
  }

  builder.keyValue(depth, key, scalarValue(builder, schema, key));
}

function emitArray(
  builder: SnippetBuilder,
  schema: JsonSchema,
  root: JsonSchema,
  key: string,
  depth: number,
  maxDepth: number,
  maxLines: number,
  includeOptional: boolean,
): void {
  const items = deref(itemSchema(schema), root);
  builder.key(depth, key);

  if (!items || typeOf(items) !== 'object' || isFreeForm(items) || depth + 1 > maxDepth) {
    builder.scalarItem(depth, items ? scalarValue(builder, items, singular(key)) : builder.placeholder(singular(key)));
    return;
  }

  const children = childKeys(items, includeOptional);
  if (children.length === 0) {
    builder.scalarItem(depth, '{}');
    return;
  }

  const [first, ...rest] = children as [string, ...string[]];
  const firstSchema = deref(items.properties?.[first], root);
  const itemDepth = builder.itemStart(
    depth,
    first,
    firstSchema ? scalarValue(builder, firstSchema, first) : builder.placeholder(first),
  );

  for (const child of rest) {
    if (builder.lineCount >= maxLines) return;
    const resolved = deref(items.properties?.[child], root);
    if (!resolved) continue;

    if (typeOf(resolved) === 'object' && !isFreeForm(resolved)) {
      builder.itemKeyOnly(itemDepth, child);
      continue;
    }
    builder.itemKey(itemDepth, child, scalarValue(builder, resolved, child));
  }
}

/**
 * A single-line value: a literal default when the schema has one, otherwise a tab stop.
 *
 * The fallback placeholder repeats the property name rather than being empty — `chart: ${3:chart}`
 * leaves something selected to type over, whereas `chart: ` parses as null and reads as a mistake.
 */
function scalarValue(builder: SnippetBuilder, schema: JsonSchema, key: string): string {
  if (schema.const !== undefined) return formatLiteral(schema.const);
  if (schema.default !== undefined) return formatLiteral(schema.default);
  if (schema.enum?.length) return builder.choice(schema.enum.map((value) => formatLiteral(value)));

  const type = typeOf(schema);

  if (type === 'boolean') return builder.choice(['true', 'false']);
  if (type === 'integer' || type === 'number') return builder.placeholder(String(schema.minimum ?? 0));
  if (type === 'object') return '{}';
  if (type === 'array') return '[]';

  if (schema.pattern) {
    const example = PATTERN_EXAMPLES.find(([re]) => re.test(schema.pattern!))?.[1];
    if (example) return builder.placeholder(example);
  }

  return builder.placeholder(key);
}

function childKeys(schema: JsonSchema, includeOptional: boolean): string[] {
  const properties = schema.properties ?? {};
  const required = schema.required ?? [];
  const keys = includeOptional ? Object.keys(properties) : required.filter((key) => key in properties);
  return orderKeys(keys);
}

/** `spec` first — it is what the user came to fill in — then everything else alphabetically. */
function orderKeys(keys: string[]): string[] {
  return [...keys].sort((a, b) => {
    if (a === 'spec') return -1;
    if (b === 'spec') return 1;
    return a.localeCompare(b);
  });
}

function formatLiteral(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return '[]';
  if (typeof value === 'object') return '{}';
  if (typeof value !== 'string') return String(value);
  return needsQuoting(value) ? `"${value.replace(/(["\\])/g, '\\$1')}"` : value;
}

/**
 * YAML reserves a handful of leading characters, and a bare `*` is an alias reference rather than
 * a string. Chart version defaults really are `*`, so this is not theoretical — an unquoted one
 * makes the whole template unparseable.
 */
function needsQuoting(value: string): boolean {
  if (value === '') return true;
  if (/^[-?:,[\]{}#&*!|>'"%@`]/.test(value)) return true;
  if (/[:#]\s/.test(value) || /\s$/.test(value)) return true;
  // Strings that would otherwise be read back as another type.
  return /^(true|false|null|yes|no|on|off|~)$/i.test(value) || /^-?\d+(\.\d+)?$/.test(value);
}

/** `parentRefs` -> `parentRef`, so a scalar list item placeholder reads sensibly. */
function singular(key: string): string {
  return key.endsWith('ies') ? `${key.slice(0, -3)}y` : key.endsWith('s') ? key.slice(0, -1) : key;
}

function kebab(kind: string): string {
  return kind
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1-$2')
    .toLowerCase();
}
