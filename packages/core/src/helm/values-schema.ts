import { deref, type JsonSchema } from '../templates/schema.js';
import { inferValuesShape, readValuesDoc, type ValuesDoc } from './values-doc.js';

/** The two files a chart can carry that say anything about its values. */
export interface ChartArtifacts {
  valuesYaml?: string;
  valuesSchemaJson?: string;
}

export interface ValuesSchemaOptions {
  /**
   * Largest object whose defaults are written out when its key is accepted from the suggestion
   * list. Zero never writes them.
   *
   * yaml-language-server expands *every* non-required property that carries a `default`, so with
   * defaults taken from a chart's values file, accepting `ingress` writes five tidy lines while
   * accepting `sftp` writes forty-three — the same mechanism, useful at one size and unusable at
   * the other. Since the only difference is how many keys the object has, that is what this caps.
   */
  maxExpandedKeys?: number;
}

const DEFAULT_MAX_EXPANDED_KEYS = 12;

/**
 * What a key accepts when the chart declares nothing and its default is `null`.
 *
 * Not decoration. yaml-language-server picks a property's insert text from its type, and for a
 * schema with no type, no properties and no items it falls through to `return propertyText` — the
 * bare key, without the `:`. Listing every type keeps validation as permissive as it was while
 * giving the completion something to work from; `string` leads because that is the type the
 * insert-text switch reads.
 */
const ANY_TYPE = ['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'];

/**
 * Build the schema that gets spliced in under `spec.values`.
 *
 * Neither input alone is enough. `values.schema.json` carries types, enums and structure but
 * usually no prose; `values.yaml` carries prose and the real defaults but no declared types. So
 * the schema is the skeleton and the comments are the flesh, and a chart missing either one still
 * gets something useful.
 */
export function buildValuesSchema(
  artifacts: ChartArtifacts,
  options: ValuesSchemaOptions = {},
): JsonSchema {
  const base = baseSchema(artifacts);
  relax(base);

  if (artifacts.valuesYaml) annotate(base, readValuesDoc(artifacts.valuesYaml));

  boundExpansion(base, options.maxExpandedKeys ?? DEFAULT_MAX_EXPANDED_KEYS);
  fillMissingTypes(base);

  return base;
}

/**
 * Keep `default` only where writing the whole object out is still helpful.
 *
 * Applied per object rather than globally: what matters is how much text accepting *this* key
 * produces, and that is decided by the number of children carrying a default.
 */
function boundExpansion(schema: JsonSchema, max: number, depth = 0): void {
  if (depth > 30 || !schema.properties) return;

  const children = Object.values(schema.properties);
  if (children.length > max) {
    for (const child of children) delete child.default;
  }

  for (const child of children) boundExpansion(child, max, depth + 1);
}

/**
 * Give every leaf a type, so the language server writes `key: ` rather than a bare `key`.
 *
 * The root is left alone: nothing completes it, and stamping a type on it would turn an empty
 * schema into a claim about the document.
 */
function fillMissingTypes(schema: JsonSchema, depth = 0): void {
  if (depth > 30) return;

  if (
    depth > 0 &&
    schema.type === undefined &&
    !schema.properties &&
    !schema.items &&
    !schema.enum &&
    schema.const === undefined &&
    !schema.anyOf &&
    !schema.oneOf &&
    !schema.allOf &&
    schema.default === undefined
  ) {
    schema.type = ANY_TYPE;
  }

  for (const child of Object.values(schema.properties ?? {})) fillMissingTypes(child, depth + 1);
  const items = Array.isArray(schema.items) ? schema.items : schema.items ? [schema.items] : [];
  for (const item of items) fillMissingTypes(item, depth + 1);
}

function baseSchema(artifacts: ChartArtifacts): JsonSchema {
  if (artifacts.valuesSchemaJson) {
    try {
      const parsed = JSON.parse(artifacts.valuesSchemaJson) as JsonSchema;
      // cert-manager's schema is a bare `{"$ref": "#/$defs/helm-values", "$defs": {…}}`, so a
      // walker that does not resolve the root pointer sees an empty object and offers nothing.
      const flattened = flatten(parsed, parsed, 0);
      if (flattened.properties && Object.keys(flattened.properties).length > 0) return flattened;
    } catch {
      // A malformed schema is not worth failing over — the values file still has something.
    }
  }

  return artifacts.valuesYaml ? (inferValuesShape(artifacts.valuesYaml) as JsonSchema) : {};
}

/**
 * Resolve every local `$ref` into a plain tree.
 *
 * Done eagerly rather than on demand because the result is handed to the language server as a
 * standalone document: it has no way to follow `#/$defs/...` pointers into a schema it never saw.
 * The depth cap is what keeps a self-referential `$defs` from running away.
 */
function flatten(schema: JsonSchema, root: JsonSchema, depth: number): JsonSchema {
  if (depth > 12) return {};

  const resolved = deref(schema, root, 0) ?? {};
  const out: JsonSchema = { ...resolved };
  delete out.$ref;
  delete out.$defs;
  delete out.definitions;

  if (out.properties) {
    const properties: Record<string, JsonSchema> = {};
    for (const [key, value] of Object.entries(out.properties)) {
      properties[key] = flatten(value, root, depth + 1);
    }
    out.properties = properties;
  }

  if (out.items) {
    out.items = Array.isArray(out.items)
      ? out.items.map((item) => flatten(item, root, depth + 1))
      : flatten(out.items, root, depth + 1);
  }

  if (out.additionalProperties && typeof out.additionalProperties === 'object') {
    out.additionalProperties = flatten(out.additionalProperties, root, depth + 1);
  }

  for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
    const branches = out[key];
    if (branches) out[key] = branches.map((branch) => flatten(branch, root, depth + 1));
  }

  return out;
}

/**
 * Remove everything that could turn into a diagnostic.
 *
 * Helm validates the *merged* values, but what sits in any one file is a fragment: a Flux release
 * splits its values between `spec.values` and a ConfigMap, and ArgoCD merges several sources. So
 * a `required` here means "this file is incomplete", which is normally true and never useful.
 * `additionalProperties: false` would likewise reject the other half of a split.
 */
function relax(schema: JsonSchema, depth = 0): void {
  if (depth > 30 || typeof schema !== 'object' || schema === null) return;

  delete schema.required;
  if (schema.additionalProperties === false) delete schema.additionalProperties;

  if (schema.properties) {
    for (const value of Object.values(schema.properties)) relax(value, depth + 1);
  }
  if (schema.items) {
    const items = Array.isArray(schema.items) ? schema.items : [schema.items];
    for (const item of items) relax(item, depth + 1);
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
    relax(schema.additionalProperties, depth + 1);
  }
  for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
    for (const branch of schema[key] ?? []) relax(branch, depth + 1);
  }
}

/**
 * Attach descriptions and defaults from `values.yaml` onto the matching schema nodes.
 *
 * Paths absent from the schema are *added* rather than skipped. A chart's schema is often only a
 * partial description of what it accepts, and a key the author documented but never declared is
 * still a key worth completing.
 */
function annotate(root: JsonSchema, docs: Map<string, ValuesDoc>): void {
  for (const [path, entry] of docs) {
    const node = ensurePath(root, path.split('.'));
    if (!node) continue;

    if (entry.description && !node.description) node.description = entry.description;
    if (entry.default !== undefined && node.default === undefined) node.default = entry.default;
    if (entry.type && !node.type) node.type = entry.type;
  }
}

/** Walk to a path, creating plain object nodes for anything the schema does not describe. */
function ensurePath(root: JsonSchema, segments: string[]): JsonSchema | undefined {
  let current = root;

  for (const segment of segments) {
    const branch = throughComposites(current);
    if (!branch) return undefined;

    branch.properties ??= {};
    branch.properties[segment] ??= {};
    current = branch.properties[segment]!;
  }

  return current;
}

/**
 * Find the branch that actually holds properties.
 *
 * Schemas generated from Go types often wrap an object in a single-branch `allOf` or in an
 * `anyOf` with a `null` alternative — cilium's `# @schema type: [null, object]` annotations
 * produce exactly that. Annotating the wrapper instead of the object would silently do nothing.
 */
function throughComposites(schema: JsonSchema, depth = 0): JsonSchema | undefined {
  if (depth > 5) return undefined;
  if (schema.properties) return schema;

  for (const key of ['allOf', 'anyOf', 'oneOf'] as const) {
    for (const branch of schema[key] ?? []) {
      if (branch.properties || branch.type === 'object') return throughComposites(branch, depth + 1);
    }
  }

  return schema;
}
